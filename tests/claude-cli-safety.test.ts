import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as ClaudeCli from '../lib/phase2/claude-cli';

// The CLI binary is read when claude-cli.ts loads, so point it at a fake first
// and load the module afterwards.
const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
const fakeBin = path.join(fakeDir, 'claude');
fs.writeFileSync(
  fakeBin,
  `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (fake)'); process.exit(0); }
const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
if (mode === 'unknown-option') { console.error("error: unknown option '--effort'"); process.exit(1); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const echo = JSON.stringify({ args, cwd: process.cwd(), input });
  const env = { type: 'result', is_error: false, stop_reason: 'end_turn', result: echo, total_cost_usd: 0.001 };
  if (mode === 'is-error') Object.assign(env, { is_error: true, subtype: 'error_during_execution', result: 'partial' });
  if (mode === 'max-tokens') Object.assign(env, { stop_reason: 'max_tokens', result: '{"drop":[' });
  console.log(JSON.stringify(env));
});
`,
);
fs.chmodSync(fakeBin, 0o755);

const realBin = process.env.SEO_AUDIT_CLAUDE_CLI_BIN;
const realSkip = process.env.SEO_AUDIT_SKIP_CLAUDE_CLI;
process.env.SEO_AUDIT_CLAUDE_CLI_BIN = fakeBin;
delete process.env.SEO_AUDIT_SKIP_CLAUDE_CLI;

let cli: typeof ClaudeCli;

void describe('claude CLI — runs as a plain text model', () => {
  before(async () => {
    cli = await import('../lib/phase2/claude-cli');
  });

  after(() => {
    delete process.env.FAKE_CLAUDE_MODE;
    if (realBin === undefined) delete process.env.SEO_AUDIT_CLAUDE_CLI_BIN;
    else process.env.SEO_AUDIT_CLAUDE_CLI_BIN = realBin;
    if (realSkip !== undefined) process.env.SEO_AUDIT_SKIP_CLAUDE_CLI = realSkip;
  });

  void it('builds argv with low effort, no tools, no MCP servers and no saved session', () => {
    assert.deepStrictEqual(cli.buildClaudeCliArgs(), [
      '-p',
      '--output-format',
      'json',
      '--effort',
      'low',
      '--tools',
      '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--setting-sources',
      'user',
    ]);
    assert.deepStrictEqual(cli.buildClaudeCliArgs('sonnet').slice(-2), ['--model', 'sonnet']);
    assert.ok(!cli.buildClaudeCliArgs().includes('--bare'), '--bare skips the OAuth login the keyless path needs');
  });

  void it('runs in a private empty folder, not the repo or the shared temp folder', () => {
    const { cwd } = cli.claudeCliSpawnOptions();
    assert.notStrictEqual(cwd, os.tmpdir());
    assert.strictEqual(path.dirname(cwd), os.tmpdir());
    assert.match(path.basename(cwd), /^seo-audit-llm-/);
    assert.deepStrictEqual(fs.readdirSync(cwd), []);
    if (process.platform !== 'win32')
      assert.strictEqual(fs.statSync(cwd).mode & 0o077, 0, 'only this user can write it');
    assert.strictEqual(cli.claudeCliSpawnOptions().cwd, cwd, 'made once per process');
  });

  void it('spawns the CLI with that argv and cwd and feeds the prompt on stdin', async () => {
    const reply = await cli.callClaudeCli('hello', undefined, false);
    assert.ok(reply);
    const echo = JSON.parse(reply) as { args: string[]; cwd: string; input: string };
    assert.deepStrictEqual(echo.args, cli.buildClaudeCliArgs());
    assert.strictEqual(fs.realpathSync(echo.cwd), fs.realpathSync(cli.claudeCliSpawnOptions().cwd));
    assert.strictEqual(echo.input, 'hello');
  });

  void it('treats an is_error envelope or a reply cut off at max_tokens as failed', async () => {
    assert.match(cli.cliEnvelopeError('{"is_error":true,"subtype":"error_max_turns"}') ?? '', /error_max_turns/);
    assert.match(cli.cliEnvelopeError('{"is_error":false,"stop_reason":"max_tokens"}') ?? '', /max_tokens/);
    assert.match(cli.cliEnvelopeError('{"is_error":false,"stop_reason":"refusal"}') ?? '', /refusal/);
    assert.strictEqual(cli.cliEnvelopeError('{"is_error":false,"stop_reason":"end_turn","result":"x"}'), null);
    assert.strictEqual(cli.cliEnvelopeError('{"is_error":false,"result":"x"}'), null, 'no stop_reason: older CLI');
    assert.strictEqual(cli.cliEnvelopeError('plain text reply'), null);

    process.env.FAKE_CLAUDE_MODE = 'is-error';
    assert.strictEqual(await cli.callClaudeCli('x', undefined, false), null);
    process.env.FAKE_CLAUDE_MODE = 'max-tokens';
    assert.strictEqual(await cli.callClaudeCli('x', undefined, false), null);
    delete process.env.FAKE_CLAUDE_MODE;
  });

  void it('recognises the unknown-option error of an older CLI', () => {
    assert.ok(cli.isUnknownOptionError("error: unknown option '--effort'"));
    assert.ok(!cli.isUnknownOptionError('API Error: 529 overloaded'));
  });

  // Last: it marks the CLI unavailable for the rest of the process.
  void it('warns once and stops using a CLI that rejects the flags', async () => {
    assert.strictEqual(cli.isClaudeCliAvailable(), true);
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
    try {
      process.env.FAKE_CLAUDE_MODE = 'unknown-option';
      assert.strictEqual(await cli.callClaudeCli('x', undefined, false), null);
      assert.strictEqual(await cli.callClaudeCli('x', undefined, false), null);
    } finally {
      console.warn = realWarn;
      delete process.env.FAKE_CLAUDE_MODE;
    }
    assert.strictEqual(warnings.length, 1, 'warned once, even without --verbose');
    assert.match(warnings[0], /does not accept the flags.*Update Claude Code/s);
    assert.strictEqual(cli.isClaudeCliAvailable(), false);
    // A good CLI would answer now, but the run no longer spawns it.
    assert.strictEqual(await cli.callClaudeCli('x', undefined, false), null);
  });
});
