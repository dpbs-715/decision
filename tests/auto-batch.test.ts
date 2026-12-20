import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, exportRecipe, replayEvaluation, type Recipe, type RunOptions } from '../src/sdk/index.ts';

const model = 'jev-1.16.0';
const api = new Client({ model });
const auto = { batchSize: 'auto', concurrency: 'auto', allowFields: ['context.query', 'item.text'], retries: 0 } as const;
const texts = (count: number) => Array.from({ length: count }, (_, i) => `text ${i}`);
const recipe: Recipe = {
  schema_version: '1', name: 'search', version: '1', input: { item: { text: 'string' }, context: { query: 'string' } },
  judgments: { relevance: { type: 'probability', question: 'Does the candidate help?', state: { text: 'item.text', query: 'context.query' } } },
  output: { sort: [{ field: 'relevance', order: 'desc' }] },
};

test('auto resolves at candidate boundaries without changing manual bodies or bypassing the worker limit', () => {
  for (const [count, batchSize, concurrency] of [
    [1, 30, 4], [30, 30, 4], [31, 30, 4], [100, 30, 4], [101, 50, 8], [300, 50, 8],
    [301, 100, 16], [1000, 100, 16], [2001, 100, 16],
  ] as const) {
    const items = texts(count);
    const plan = api.previewRank('query', items, auto);
    const manual = api.previewRank('query', items, { ...auto, batchSize, concurrency });
    assert.equal(plan.status, 'success');
    assert.equal(manual.status, 'success');
    assert.deepEqual(plan.requests, manual.requests);
    assert.equal(plan.schedule.batch_size, batchSize);
    assert.equal(plan.schedule.concurrency, concurrency);
    assert.equal(plan.schedule.effective_concurrency, Math.min(plan.requests.length, concurrency));
    assert.equal(plan.requests.length, Math.ceil(count / batchSize));
    assert.equal(plan.judgment_count, count);
  }
});

test('each auto flag is independent, and numeric settings and legacy defaults remain authoritative', () => {
  const input = texts(101);
  for (const [settings, size, limit, count] of [
    [{}, undefined, 1, 101], [{ concurrency: 'auto' }, undefined, 8, 101],
    [{ batchSize: 'auto' }, 50, 1, 3], [{ batchSize: 'auto', concurrency: 2 }, 50, 2, 3],
    [{ batchSize: 10, concurrency: 'auto' }, 10, 8, 11], [{ batchSize: 1, concurrency: 'auto' }, undefined, 8, 101],
  ] as const) {
    const plan = api.previewRank('query', input, { allowFields: auto.allowFields, ...settings });
    assert.equal(plan.status, 'success');
    assert.equal(plan.schedule.batch_size, size);
    assert.equal(plan.schedule.concurrency, limit);
    assert.equal(plan.requests.length, count);
    if (!size) assert.deepEqual(plan.requests[0]!.body.state, { query: 'query', text: input[0] });
  }
});

test('auto respects estimated token budgets, field ceilings and unsupported provider boundaries before credentials', async () => {
  const rows = texts(30);
  const one = api.previewRank('query', rows.slice(0, 2), auto);
  assert.equal(one.status, 'success');
  const tokenRateLimit = one.requests[0]!.estimated_tokens!;
  const plan = api.previewRank('query', rows, { ...auto, tokenRateLimit, rateLimit: 2 });
  assert.equal(plan.status, 'success');
  assert.equal(plan.schedule.batch_size, 30);
  assert.equal(plan.schedule.effective_concurrency, 4);
  assert.equal(plan.schedule.rate_limit, 2);
  assert.equal(plan.schedule.token_rate_limit, tokenRateLimit);
  assert.ok(plan.requests.length >= 15 && plan.requests.every(r => r.estimated_tokens! <= tokenRateLimit));
  const limited = new Client({ model, allowedFields: ['context.query'], apiKey() { throw new Error('must not read credentials'); } });
  const denied = await limited.rank('private query', rows, auto);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.doesNotMatch(JSON.stringify(denied), /private query|text 0/);
  const custom = new Client({ model: 'test', provider: { name: 'test', models: ['test'], capabilities: ['probability'],
    async execute() { throw new Error('do not fall back'); } } });
  const blocked = await custom.rank('query', rows, auto);
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.error.code, 'INCOMPATIBLE_MODEL');
  assert.equal(custom.previewRank('query', rows, { ...auto, batchSize: 1 }).status, 'success');
});

test('auto sizes each evaluation case independently, uses one shared pool and replays its resolved evidence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'evaluation.jsonl');
  const cases = [40, 101].map((n) => ({ id: `c${n}`, context: { query: `query ${n}` }, items: texts(n).map((text, i) => ({ id: `i${i}`, text })) }));
  const dataset = { schema_version: '1', split: 'holdout', cases } as const;
  const seen: unknown[] = [];
  const client = new Client({ model, apiKey: 'fixture-key', fetch: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    seen.push(body);
    const answers = Object.fromEntries(Object.keys(body.questions).map(key => [key, { type: 'noul', noul: 0.75 }]));
    return Response.json({ model, usage: { input_tokens: 20, output_tokens: 2 }, answers });
  } });
  const preview = client.previewEvaluation(recipe, dataset, auto);
  assert.equal(preview.status, 'success');
  assert.deepEqual(preview.requests.map(r => r.indices!.length), [30, 10, 50, 50, 1]);
  assert.equal(preview.schedule.batch_size, 50);
  assert.equal(preview.schedule.concurrency, 8);
  assert.equal(preview.schedule.effective_concurrency, 5);
  const result = await client.runEvaluation(recipe, dataset, { ...auto, record });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen, preview.requests.map(r => r.body));
  const header = JSON.parse(readFileSync(record, 'utf8').split('\n')[0]!);
  assert.equal(header.batch_size, 50);
  assert.equal(header.version, 'evaluation-batch-v1');
  const restored = replayEvaluation(record);
  assert.equal(restored.status, 'success');
  assert.deepEqual(restored.predictions, result.predictions);
});

test('an automatic concurrency ceiling bounds simultaneous attempts even when batching is manual', async () => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let active = 0, peak = 0;
  const client = new Client({ model, apiKey: 'fixture-key', fetch: async (_, init) => {
    peak = Math.max(peak, ++active);
    if (active === 4) started.resolve();
    await release.promise;
    active--;
    const answers = Object.fromEntries(Object.keys(JSON.parse(String(init?.body)).questions).map(k => [k, { type: 'noul', noul: 0.5 }]));
    return Response.json({ model, usage: { input_tokens: 1, output_tokens: 1 }, answers });
  } });
  const pending = client.rank('query', texts(30), { ...auto, batchSize: 3 });
  await started.promise;
  assert.equal(active, 4);
  release.resolve();
  const result = await pending;
  assert.equal(result.status, 'success');
  assert.equal(result.requests.length, 10);
  assert.equal(peak, 4);
});

test('CLI accepts only exact auto for batch size and concurrency, never rate limits or export', () => {
  function invoke(flags: string[], status = 0) {
    const task = spawnSync(process.execPath, ['src/cli/index.ts', ...flags], { input: JSON.stringify(texts(101)), env: {}, encoding: 'utf8' });
    assert.equal(task.status, status, task.stdout || task.stderr);
    return JSON.parse(task.stdout);
  }
  const args = ['rank', 'query', '--input', '-', '--model', model, '--preview', '--allow-fields', auto.allowFields.join(','), '--retries', '0'];
  assert.deepEqual(invoke([...args, '--batch-size', 'auto', '--concurrency=auto']), api.previewRank('query', texts(101), auto));
  for (const bad of [['--batch-size', 'Auto'], ['--concurrency', 'auto '], ['--rate-limit', 'auto'], ['--token-rate-limit', 'auto'],
    ['--batch-size', 'auto', '--batch-size', '2']]) assert.equal(invoke([...args, ...bad], 2).error.code, 'INVALID_ARGUMENTS');
  for (const key of ['batchSize', 'concurrency']) {
    const invalid = { ...auto, [key]: 'AUTO' } as RunOptions;
    assert.equal(api.previewRank('query', ['A'], invalid).status, 'failed');
    assert.equal(exportRecipe({ command: 'rank', options: { fields: ['title'], [key]: 'auto' } }).status, 'failed');
  }
  const preview = invoke(['eval', 'run', 'examples/knowledge-search', '--dataset', 'examples/evaluation/dataset.yaml', '--candidates',
    'examples/knowledge-search/input.json', '--model', model, '--allow-fields', 'context.query,item.title,item.summary',
    '--batch-size', 'auto', '--concurrency', 'auto', '--preview']);
  assert.equal(preview.requests.length, 3);
  assert.equal(preview.schedule.effective_concurrency, 3);
});
