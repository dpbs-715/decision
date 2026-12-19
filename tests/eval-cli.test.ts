import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scorePredictions } from '../src/sdk/index.ts';

function stdout(args: string[], expected = 0, input = '') {
  const child = spawnSync(process.execPath, ['src/cli/index.ts', 'eval', ...args], {
    env: { HOME: join(tmpdir(), 'decision-empty-' + process.pid) }, input, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, expected, child.stdout || child.stderr);
  assert.equal(child.stderr, '');
  return child.stdout;
}
function cli(args: string[], expected = 0, input = '') {
  return JSON.parse(stdout(args, expected, input));
}

test('CLI JSONL scoring matches the SDK; --require-pass affects only the exit code', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gold = join(dir, 'gold.jsonl');
  const config = join(dir, 'eval.yaml');
  writeFileSync(gold, '{"id":"a","decision":"accepted"}\n');
  writeFileSync(config, 'gates:\n  minimum: { accuracy: 1 }\n');
  const args = ['score', '--predictions', '-', '--gold', gold];
  const prediction = { id: 'a', decision: 'rejected' } as const;
  const text = JSON.stringify([prediction]);
  const result = cli([...args, '--config', config], 0, text);
  assert.deepEqual(result, scorePredictions([prediction], [{ id: 'a', decision: 'accepted' }], { gates: { minimum: { accuracy: 1 } } }));
  assert.equal(result.status, 'success');
  assert.equal(result.gate.status, 'failed');
  assert.deepEqual(cli([...args, '--config', config, '--require-pass'], 6, text), result);
  const noGates = cli(args, 0, text);
  assert.deepEqual(cli([...args, '--require-pass'], 2, text), noGates);
  assert.equal(cli([...args, '--config', config, '--require-pass'], 0, '[{"id":"a","decision":"accepted"}]').gate.status, 'passed');
  assert.equal(cli([...args, '--config', config, '--require-pass'], 6, '[]').gate.status, 'inconclusive');
  assert.equal(cli([...args, '--execute'], 2, text).error.code, 'INVALID_ARGUMENTS');
  assert.equal(cli([...args, '--gold', gold], 2, text).error.code, 'INVALID_ARGUMENTS');
});

test('an explicit dataset and shared candidate file verify the input, without leaking either to the report', () => {
  const result = cli(['score', '--predictions', 'examples/evaluation/candidate.jsonl', '--gold', 'examples/evaluation/gold.jsonl',
    '--dataset', 'examples/evaluation/dataset.yaml', '--candidates', 'examples/knowledge-search/input.json']);
  assert.equal(result.split, 'development');
  assert.equal(result.unverified, 0);
  assert.equal(result.metrics['hit@1'].value, 0.5);
  assert.doesNotMatch(JSON.stringify(result), /overselling|notes\/|Transaction isolation/);
});

test('scored reports support offline comparisons and never auto-update the baseline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseline = join(dir, 'base.json');
  const current = join(dir, 'candidate.json');
  const config = join(dir, 'gates.json');
  const score = (name: string) => cli(['score', '--gold', 'examples/evaluation/gold.jsonl', '--predictions', `examples/evaluation/${name}.jsonl`]);
  const before = score('baseline');
  const after = score('candidate');
  writeFileSync(baseline, JSON.stringify(before));
  writeFileSync(current, JSON.stringify(after));
  writeFileSync(config, JSON.stringify({ gates: { max_regressions: { 'hit@1': 0 } } }));
  const args = ['compare', baseline, current, '--config', config];
  const diff = cli(args);
  assert.equal(diff.gate.status, 'failed');
  const table = stdout([...args, '--format', 'table', '--require-pass'], 6);
  assert.match(table, /METRIC.*PAIRED.*BASELINE.*CURRENT.*DELTA/i);
  assert.match(table, /hit@1.*stock.*git/);
  assert.match(table, /gate=failed/);
  const plain = stdout(['score', '--predictions', 'examples/evaluation/candidate.jsonl', '--gold', 'examples/evaluation/gold.jsonl', '--format', 'text']);
  assert.match(plain, /metric=hit@1.*value=0\.5.*denominator=2/);
  assert.deepEqual(diff.metrics['hit@1'].improved, ['stock']);
  assert.deepEqual(diff.metrics['hit@1'].regressed, ['git']);
  assert.deepEqual(cli([...args, '--require-pass'], 6), diff);
  assert.deepEqual(cli(['compare', baseline, baseline]).metrics['hit@1'].unchanged, ['git', 'stock']);
  assert.equal(cli(['compare', baseline, 'examples/evaluation/gold.jsonl'], 2).status, 'failed');
  writeFileSync(config, JSON.stringify({ baseline: 'base.json', gates: { max_regressions: { 'hit@1': 0 } } }));
  assert.deepEqual(cli(['compare', current, '--config', config]), diff);
  assert.equal(cli(['compare', current, '--baseline', current, '--config', config, '--require-pass']).gate.status, 'passed');
  assert.equal(readFileSync(baseline, 'utf8'), JSON.stringify(before));
});
