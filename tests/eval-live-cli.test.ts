import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

const source = ['examples/knowledge-search', '--dataset', 'examples/evaluation/dataset.yaml', '--candidates', 'examples/knowledge-search/input.json'];
const model = ['--model', 'jev-1.16.0', '--allow-fields', 'context.query,item.title,item.summary'];
const gold = ['--gold', 'examples/evaluation/gold.jsonl'];
const gates = ['--config', 'examples/evaluation/gates.yaml', '--require-pass'];
const good = String.raw`const { state } = JSON.parse(init.body);
  if (Object.keys(state).sort().join() !== 'question,summary,title' || /(?:gold|expected|notes\/|relevant_ids)/.test(init.body)) process.exit(93);
  const match = state.question.includes('overselling') ? state.title.includes('stock') : state.question.includes('Git') && state.title.includes('Git');
  return Response.json({ model: 'jev-1.16.0', usage: {input_tokens: 10, output_tokens: 1}, answers: {q0:{type:'noul',noul:match ? 0.9 : 0.1}} });`;

function cli(args: string[], status = 0, transport?: string) {
  const preload = `globalThis.fetch = async (_, init) => { ${transport ?? 'process.exit(92);'} };`;
  const child = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'src/cli/index.ts', 'eval', ...args], {
    env: { HOME: join(tmpdir(), 'decision-empty-' + process.pid), ...(transport && { TYPESAFE_API_KEY: 'synthetic-only' }) },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr || child.stdout);
  assert.equal(child.stderr, '');
  return args.includes('--format') ? child.stdout : JSON.parse(child.stdout);
}

test('eval preview uses the same batch, without credentials, and invalid combinations never execute', () => {
  const preview = cli(['run', ...source, ...model, '--preview']);
  assert.equal(preview.requests.length, 9);
  assert.deepEqual(cli([...source, ...model, ...gold, '--preview']), preview);
  assert.deepEqual(cli([...source, ...model, '--gold', 'not-available.jsonl', '--preview']), preview);
  assert.doesNotMatch(JSON.stringify(preview), /expected|relevant_ids|notes\//);
  assert.equal(cli([...source, '--execute', '--model', 'jev-1.16.0'], 4).error.code, 'NOT_AUTHORIZED');
  for (const command of [
    [...source, ...model], ['run', ...source, ...model, '--execute'], ['run', ...source, ...model, '--preview', '--record', 'forbidden'],
    [...source, ...model, '--execute', '--preview'], [...source, ...model, '--execute', '--prediction', 'bad'],
    ['score', ...gold, '--evidence', 'unknown', '--execute'], ['--predictions', 'x', ...gold, '--execute'],
    ['score', ...gold, '--evidence', 'x', '--predictions', 'x'], [...source, ...model, '--preview', '--require-pass'],
  ]) assert.equal(cli(command, 2).error.code, 'INVALID_ARGUMENTS');
});

test('one-shot and staged evaluation agree, including baseline selection and offline rescoring', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-eval-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'evaluation.jsonl');
  const base = join(dir, 'baseline.json');
  const run = cli(['run', ...source, ...model, '--execute', '--record', record, '--concurrency', '3'], 0, good);
  assert.equal(run.kind, 'predictions');
  assert.equal(run.execution.total, 9);
  assert.deepEqual(run.predictions.map((row: { ranked_ids: string[] }) => row.ranked_ids), [['stock'], ['branches'], []]);
  const offline = cli(['score', '--evidence', record, ...gold]);
  assert.equal(offline.metrics['hit@1'].value, 1);
  assert.equal(offline.split, 'development');
  assert.equal(offline.metrics.no_match_accuracy.value, 1);
  const current = cli([...source, ...model, ...gold, '--execute'], 0, good);
  assert.deepEqual(current.score, offline);
  const snapshot = join(dir, 'current.json');
  writeFileSync(snapshot, JSON.stringify(current));
  assert.equal(cli(['compare', snapshot, snapshot, ...gates]).gate.status, 'passed');
  assert.equal(current.execution.record, undefined);
  const baseline = cli(['score', '--predictions', 'examples/evaluation/baseline.jsonl', ...source.slice(1), ...gold]);
  writeFileSync(base, JSON.stringify(baseline));
  const compare = ['--baseline', base, ...gates];
  const report = cli([...source, ...model, ...gold, '--execute', ...compare], 0, good);
  assert.equal(report.gate.status, 'passed');
  assert.deepEqual(report.comparison.metrics['hit@1'].improved, ['stock']);
  const saved = cli(['--evidence', record, ...gold, ...compare]);
  assert.deepEqual(saved.comparison, report.comparison);
  assert.deepEqual(saved.score, report.score);
  assert.equal(readFileSync(base, 'utf8'), JSON.stringify(baseline));
  const text = cli(['--evidence', record, ...gold, ...compare, '--format', 'table']);
  assert.match(text, /gate=passed/);
  assert.match(text, /hit@1.*stock/);
  const external = cli(['--predictions', 'examples/evaluation/candidate.jsonl', ...source.slice(1), ...gold, ...compare], 6);
  assert.equal(external.gate.status, 'failed');
  const changed = join(dir, 'different.yaml');
  writeFileSync(changed, readFileSync('examples/knowledge-search/recipe.yaml', 'utf8').replace('0.70', '0.95'));
  const revised = cli(['score', '--evidence', record, '--recipe', changed, ...gold]);
  assert.equal(revised.metrics['hit@1'].value, 0);
  assert.equal(revised.metrics['raw_hit@1'].value, 1);
});

test('execution failures, partial results, deadline and Ctrl+C take precedence over --require-pass', () => {
  const args = [...source, ...model, ...gold, ...gates, '--execute'];
  const gated = cli(args, 6, good); // A relative gate without a baseline.
  assert.equal(gated.gate.status, 'inconclusive');
  assert.deepEqual(cli(args.filter((arg) => arg !== '--require-pass'), 0, good), gated);
  assert.equal(cli([...source, ...model, ...gold, '--execute', '--require-pass'], 2, good).gate.status, 'not_configured');
  assert.equal(cli(args, 1, 'return new Response(null, {status:500});').status, 'failed');
  assert.equal(cli(args, 4, 'return new Response(null, {status:403});').error.code, 'ACCESS_DENIED');
  const partial = cli([...args, '--best-effort'], 3, `if (JSON.parse(init.body).state.question.includes('Git')) return new Response(null, {status:500}); ${good}`);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.score.counts.failed, 1);
  assert.equal(partial.gate.status, 'failed');
  const hang = 'return new Promise(() => {});';
  assert.equal(cli([...args, '--deadline', '80ms'], 5, hang).status, 'timed_out');
  const interrupt = process.platform === 'win32' ? "process.emit('SIGINT')" : "process.kill(process.pid, 'SIGINT')";
  assert.equal(cli(args, 130, `${interrupt}; ${hang}`).status, 'cancelled');
});
