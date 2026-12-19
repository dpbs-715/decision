import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the real CLI and SDK serialization with no socket or real credentials.
function cli(args: string[], status: number, transport: string) {
  const preload = `globalThis.fetch = async (_, init) => { ${transport} };`;
  const res = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    'src/cli/index.ts', 'check', 'Is there a delay?', '--model', 'jev-1.16.0', '--execute', '--input', '-',
    '--allow-fields', 'item.text', ...args], {
    input: '["A", "B"]', env: { HOME: join(tmpdir(), 'decision-empty-home-' + process.pid), TYPESAFE_API_KEY: 'synthetic-only' }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, status, res.stderr || res.stdout);
  assert.equal(res.stderr, '');
  return res.stdout.trim().split('\n').map((line) => JSON.parse(line));
}
const stream = ['--stream', '--format', 'jsonl', '--best-effort'];
const transport = `
 const text = JSON.parse(init.body).state.text;
 if (text === 'A') return new Response('private response', {status: 500});
 return Response.json({ model: 'jev-1.16.0', usage: {input_tokens: 10, output_tokens: 1}, answers: {q0:{type:'noul',noul:0.91}} });`;

test('streamed JSONL includes item failures and one final summary with a partial exit code', () => {
  const rows = cli([...stream, '--order', 'input', '--concurrency', '2', '--timeout', '2s', '--deadline', '1m'], 3, transport);
  assert.deepEqual(rows.map(({ type, status }) => [type, status]), [['item', 'failed'], ['item', 'success'], ['summary', 'partial']]);
  assert.deepEqual(rows.slice(0, 2).map((row) => row.index), [0, 1]);
  assert.equal(rows[1].judgments.probability, 0.91);
  assert.equal(rows[2].total, 2);
  assert.equal(rows[2].succeeded, 1);
  assert.ok(!('items' in rows[2]));
  assert.doesNotMatch(JSON.stringify(rows), /private response|synthetic-only/);
});

test('non-streaming JSONL projects groups and reports the final counts', () => {
  const rows = cli(['--format', 'jsonl', '--threshold', '0.7', '--best-effort'], 3, transport);
  assert.deepEqual(rows[0].group, ['groups', 'accepted']);
  assert.equal(rows[0].index, 1);
  assert.equal(rows[1].code, 'EXECUTION_UNKNOWN');
  assert.equal(rows[2].failed, 1);
  assert.equal(rows[2].type, 'summary');
});

test('invalid CLI stream and duration settings are rejected before execution', () => {
  for (const flags of [['--stream', '--best-effort'], ['--stream', '--format', 'jsonl'], ['--order', 'input'],
    ['--timeout', '5'], ['--deadline', '0s'], ['--rate-limit', '0'], ['--concurrency', '2.5']]) {
    const [error] = cli(flags, 2, 'throw new Error("must not run");');
    assert.equal(error.error.code, 'INVALID_ARGUMENTS');
  }
});

test('JSONL input is validated in full and preview shows the resolved schedule without running it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-jsonl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'items.jsonl');
  function preview(data: string, exit: number) {
    writeFileSync(path, data);
    const child = spawnSync(process.execPath, ['src/cli/index.ts', 'check', 'Is there a delay?', '--model', 'jev-latest',
      '--preview', '--input', path, '--fields', 'title', '--id-field', 'id', '--allow-fields', 'item.title', ...stream,
      '--deadline', '2m', '--timeout', '2500ms', '--concurrency', '4', '--rate-limit', '5'], { env: { HOME: dir }, encoding: 'utf8' });
    assert.equal(child.status, exit, child.stdout || child.stderr);
    return JSON.parse(child.stdout);
  }
  const first = '{"title":"A","id":"1"}\n';
  const plan = preview(first + '{"title":"B","id":"2"}\n', 0);
  assert.equal(plan.requests.length, 2);
  assert.deepEqual(plan.schedule, { concurrency: 4, rate_limit: 5, timeout_ms: 2500, deadline_ms: 120000, retries: 2, stream_order: 'completion' });
  assert.equal(preview(first + first, 2).error.code, 'DUPLICATE_ID');
  assert.equal(preview(first + '{"bad":"private","bad":1}\n', 2).error.code, 'INVALID_DOCUMENT');
});

test('CLI returns distinct deadline and cancellation exits even during a request', () => {
  const hang = 'return new Promise(() => {});';
  const [timed] = cli(['--deadline', '50ms'], 5, hang);
  assert.equal(timed.status, 'timed_out');
  // Windows process.kill terminates the child instead of delivering a console event.
  const interrupt = process.platform === 'win32' ? "process.emit('SIGINT')" : "process.kill(process.pid, 'SIGINT')";
  const [cancelled] = cli(stream, 130, `${interrupt}; ${hang}`);
  assert.equal(cancelled.type, 'summary');
  assert.equal(cancelled.status, 'cancelled');
});
