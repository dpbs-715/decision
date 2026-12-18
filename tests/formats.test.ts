import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const example = 'examples/knowledge-search';
const simulated = ['simulate', example, '--input', `${example}/items.json`];
const live = ['check', 'Is there a delay?', '--model', 'jev-1.16.0', '--input', '-', '--allow-fields', 'item.title',
  '--fields', 'title', '--id-field', 'id', '--return-fields', 'path'];
const items = [{ id: 'a', title: 'first', path: 'a.md', secret: 'private-field' },
  { id: 'b', title: 'second', path: 'b.md', secret: 'private-field' }];
const preload = `globalThis.fetch = async (_, init) => {
  if (JSON.parse(init.body).state.title === 'first') return new Response('private-response', {status: 500});
  return Response.json({ model: 'jev-1.16.0', usage: { input_tokens: 2, output_tokens: 1 }, answers: { q0: { type: 'noul', noul: 0.91 } } });
};`;
function cli(args: string[], status = 0, data: unknown = items) {
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'src/cli/index.ts', ...args], {
    input: JSON.stringify(data), env: { HOME: join(tmpdir(), 'decision-empty-' + process.pid), TYPESAFE_API_KEY: 'synthetic-only' },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout || result.stderr);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-field|private-response|synthetic-only/);
  return result.stdout.trimEnd();
}

for (const format of ['table', 'text']) {
  test(`${format}: simulations show only projected rows, preserve ranks and explain empty groups`, () => {
    const output = cli([...simulated, '--format', format]);
    assert.match(output, /simulated/i);
    assert.match(output, /atomic-stock-updates/);
    assert.match(output, /0\.97/);
    assert.match(output, /transaction-isolation/);
    assert.match(output, /uncertain/);
    assert.doesNotMatch(output, /git-branches/);
    assert.match(output, /total[:= ]+3/i);
    assert.match(output, /rejected[:= ]+0/i);
    if (format === 'table') assert.match(output, /index.*rank.*id.*judgments/i);
    else assert.match(output, /index=2.*rank=1/);
  });

  test(`${format}: test assertions include differences and failure exit codes`, () => {
    const success = cli(['test', example, '--format', format]);
    assert.match(success, /passed[:= ]+5/i);
    const failure = cli(['test', example, '--format', format, '--cases', '-'], 1, {
      cases: [{ name: 'upper bound', judgments: { relevance: 0.7 }, expect: { decision: 'uncertain' } }],
    });
    assert.match(failure, /upper bound/);
    assert.match(failure, /decision/);
    assert.match(failure, /expected.*uncertain.*actual.*accepted/i);
    assert.match(failure, /failed[:= ]+1/i);
  });

  test(`${format}: preview only displays authorized state and execution preserves partial and strict errors`, () => {
    const plan = cli([...live, '--preview', '--format', format]);
    assert.match(plan, /preview/i);
    assert.match(plan, /jev-1.16.0/);
    assert.match(plan, /Is there a delay/);
    assert.match(plan, /first/);
    assert.doesNotMatch(plan, /a\.md/);
    const partial = cli([...live, '--execute', '--best-effort', '--format', format], 3);
    assert.match(partial, /partial/i);
    assert.match(partial, /EXECUTION_UNKNOWN/);
    assert.match(partial, /0\.91/);
    assert.match(partial, /b\.md/);
    assert.doesNotMatch(partial, /first|second/);
    assert.match(cli([...live, '--execute', '--format', format], 1), /EXECUTION_UNKNOWN/);
  });
}

test('replay shows partial coverage, missing indices and stable decisions in human formats', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-format-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'record.jsonl');
  cli([...live, '--execute', '--best-effort', '--record', record, '--threshold', '0.7'], 3);
  const output = cli(['replay', record, '--allow-partial', '--format', 'table'], 3);
  assert.match(output, /partial/);
  assert.match(output, /accepted/);
  assert.match(output, /EXECUTION_UNKNOWN/);
  assert.doesNotMatch(output, /b\.md/);
});

test('terminal output escapes control sequences and shows metrics, distinct single states and multiple labels', () => {
  const hostile = 'abc\nnext\u001b[31mred\u001b[0m\r\u009b';
  const output = cli(['simulate', example, '--format', 'text', '--input', '-'], 0, { id: hostile, judgments: { relevance: 1 } });
  assert.doesNotMatch(output, /\u001b|\u009b|\r|\nnext/);
  assert.match(output, /abc/);
  const single = cli(['simulate', 'examples/document-review', '--input', 'examples/document-review/items.json', '--format=table']);
  assert.match(single, /publish/);
  assert.match(single, /quality=4\.1/);
  assert.match(single, /uncertain/);
  const multi = cli(['simulate', 'examples/issue-triage', '--input', '-', '--format', 'text'], 0,
    { judgments: { slow: 0.8, layer: 'server', exposure: 0.5 } });
  assert.match(multi, /performance.*accepted/);
  assert.match(multi, /backend.*accepted/);
  assert.match(multi, /security.*uncertain/);
});

test('long table cells wrap without truncating, adding padding to other rows or splitting a grapheme', () => {
  const id = 'a'.repeat(250) + '👩‍💻';
  const output = cli(['simulate', example, '--format', 'table', '--input', '-'], 0, [
    { id, judgments: { relevance: 0.9 } }, { id: 'short', judgments: { relevance: 0.8 } },
  ]);
  assert.ok(output.split('\n').every((line) => line.length <= 125));
  assert.match(output, /👩‍💻/);
  const ids = output.split('\n').slice(4).map((line) => line.split('|')[2]?.trim()).join('');
  assert.equal(ids, id + 'short');
});

test('the default stays JSON, unsupported formats and non-JSONL streaming are rejected before execution', () => {
  assert.deepEqual(JSON.parse(cli(simulated)), JSON.parse(cli([...simulated, '--format', 'json'])));
  for (const args of [[...simulated, '--format', 'html'], [...live, '--execute', '--provider', './plugin.js'],
    [...live, '--execute', '--format', 'table', '--stream', '--best-effort'],
    [...live, '--execute', '--format', 'text', '--format', 'json']]) {
    assert.equal(JSON.parse(cli(args, 2)).error.code, 'INVALID_ARGUMENTS');
  }
});
