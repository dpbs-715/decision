import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client, replay, replayEvaluation, type Recipe, type RequestBody, type Transport } from '../src/sdk/index.ts';

const model = 'jev-1.16.0';
const query = '如何避免库存超卖';
const options = { batchSize: 30, allowFields: ['context.query', 'item.summary'], fields: ['summary'], idField: 'id', returnFields: ['path'] };
const candidates = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `local-${i}`, summary: `库存更新 ${i}`, path: `/private/${i}.md`, gold: 'hidden-answer',
}));
const state = { query: 'context.query', note: 'item.summary' };
const recipe: Recipe = {
  schema_version: '1', name: 'search', version: '1', input: { context: { query: 'string' }, item: { summary: 'string' } },
  judgments: {
    relevance: { type: 'probability', question: 'Does the note answer the query?', state },
    actionable: { type: 'probability', question: 'Does the note describe a procedure?', state },
  },
  decision: { mode: 'boolean', when: { relevance: { accept: { gte: 0 } } } },
  output: { sort: [{ field: 'relevance', order: 'desc' }], limits: { accepted: 2 } },
};
const usage = { input_tokens: 45, output_tokens: 2 };
function answer(...values: number[]) {
  return Response.json({ model, usage, answers: Object.fromEntries(values.map((noul, i) => [`q${i}`, { type: 'noul', noul }]).reverse()) });
}
function client(fetch: Transport) { return new Client({ model, apiKey: 'fixture-key', fetch }); }
function evidence(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'evidence.jsonl');
}

test('native preview counts every candidate and judgment before output limits, leaving default requests unchanged', () => {
  const api = new Client({ model });
  for (const n of [10, 30, 100, 300, 1000, 10000]) {
    const items = candidates(n);
    const plan = api.preview(recipe, { context: { query }, items }, { ...options, concurrency: 4 });
    assert.equal(plan.status, 'success');
    assert.equal(plan.total, n);
    assert.equal(plan.judgment_count, 2 * n);
    assert.equal(plan.requests.length, Math.ceil(n / 30));
    assert.equal(plan.requests.reduce((sum, r) => sum + Object.keys(r.body.questions).length, 0), 2 * n);
    assert.deepEqual(plan.requests.flatMap((r) => r.indices), items.map((_, i) => i));
  }
  const items = candidates(3);
  const { batchSize: _, ...ordinary } = options;
  const single = api.previewRank(query, items, ordinary);
  assert.equal(single.status, 'success');
  assert.equal(single.requests.length, items.length);
  assert.deepEqual(api.previewRank(query, items, { ...options, batchSize: 1 }), single);
  assert.deepEqual(single.requests[0]!.body.state, { query, summary: items[0]!.summary });
});

test('rank wire matches preview, keeps local fields out, and joins out-of-order batches before stable sorting and replay', async (t) => {
  const record = evidence(t);
  const items = candidates(5);
  const opts = { ...options, batchSize: 2, concurrency: 2 };
  const bodies: RequestBody[] = [];
  const first = Promise.withResolvers<Response>();
  const third = Promise.withResolvers<void>();
  const api = client(async (_, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) return first.promise;
    if (bodies.length === 2) return answer(0.9, 0.1);
    third.resolve();
    return answer(0.99);
  });
  const plan = api.previewRank(query, items, opts);
  assert.equal(plan.status, 'success');
  assert.equal(plan.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(plan), /local-|private|hidden-answer/);
  assert.deepEqual(plan.requests[0]!.body.state, { query });
  const question = plan.requests[0]!.body.questions.q0!;
  assert.ok('instructions' in question);
  assert.deepEqual(question.instructions, { question: 'Does the candidate provide information that helps answer the query?', candidate: { summary: items[0]!.summary } });
  const pending = api.rank(query, items, { ...opts, record });
  items[4]!.summary = 'mutation';
  await third.promise;
  first.resolve(answer(0.1, 0.9));
  const run = await pending;
  assert.ok('items' in run, JSON.stringify(run));
  assert.deepEqual(bodies, plan.requests.map((r) => r.body));
  assert.deepEqual(run.items.map((row) => row.index), [4, 1, 2, 0, 3]);
  assert.equal(run.items[0]!.fields!.path, '/private/4.md');
  assert.equal(run.judgment_count, 5);
  assert.deepEqual(run.requests.map((r) => r.indices), [[0, 1], [2, 3], [4]]);
  assert.equal(run.requests.reduce((n, r) => n + r.usage!.input_tokens!, 0), 135);
  assert.doesNotMatch(readFileSync(record, 'utf8'), /库存|private|hidden-answer|fixture-key/);
  const restored = replay(record);
  assert.ok('items' in restored);
  assert.deepEqual(restored.items, run.items.map(({ fields: _, ...row }) => row));
});

test('two judgments per candidate map by question key, with independent context per evaluation case', async (t) => {
  const record = evidence(t);
  const seen: RequestBody[] = [];
  const api = client(async (_, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return seen.length === 1 ? answer(0.2, 0.9, 0.4, 0.1, 0.6, 0.3) : answer(0.9, 0.4, 0.1, 0.8, 0.2, 0.3);
  });
  const dataset = { schema_version: '1', split: 'holdout', items: candidates(3), cases: [
    { id: 'one', context: { query } }, { id: 'two', context: { query: 'other' } },
  ] } as const;
  const result = await api.runEvaluation(recipe, dataset, { record, allowFields: options.allowFields, batchSize: 30 });
  assert.equal(result.status, 'success');
  assert.deepEqual(seen.map((r) => r.state), [{ query }, { query: 'other' }]);
  assert.doesNotMatch(JSON.stringify(seen), /local-|hidden-answer|private/);
  assert.deepEqual(result.predictions.map((r) => 'ranked_ids' in r && r.ranked_ids), [['local-2', 'local-1'], ['local-0', 'local-2']]);
  assert.equal(result.execution.judgment_count, 12);
  const restored = replayEvaluation(record);
  assert.equal(restored.status, 'success');
  assert.deepEqual(restored.predictions, result.predictions);
  assert.equal(replay(record).status, 'failed');
});

test('capacity splits on UTF-8 bytes and rejects oversized or unauthorized input before credentials', async () => {
  let reads = 0;
  const api = new Client({ model, apiKey: () => { reads++; return undefined; } });
  const items = candidates(4).map((row) => ({ ...row, summary: '文'.repeat(8000) }));
  const plan = api.previewRank(query, items, options);
  assert.equal(plan.status, 'success');
  assert.deepEqual(plan.requests.map((r) => r.indices), [[0, 1], [2, 3]]);
  for (const request of plan.requests) {
    const size = Buffer.byteLength(JSON.stringify(request.body));
    assert.ok(size <= 64000);
    assert.equal(request.estimated_tokens, size);
  }
  for (const [rows, opts, code] of [
    [[...items, { ...candidates(5)[4]!, summary: '文'.repeat(11000) }], options, 'INPUT_TOO_LARGE'],
    [[...items, { ...candidates(5)[4]!, summary: 123 }], options, 'INVALID_INPUT'],
    [items, { ...options, allowFields: ['context.query'] }, 'NOT_AUTHORIZED'],
    [items, { ...options, fields: ['path'], allowFields: ['context.query', 'item.path'] }, 'INVALID_FIELD'],
    [items, { ...options, fields: ['id'], allowFields: ['context.query', 'item.id'] }, 'INVALID_FIELD'],
  ] as const) {
    const result = await api.rank(query, rows, opts);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code);
    assert.doesNotMatch(JSON.stringify(result), /文|private|hidden-answer/);
  }
  for (const batchSize of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const bad = await api.rank(query, items, { ...options, batchSize });
    assert.equal(bad.status, 'failed');
    assert.equal(bad.error.code, 'INVALID_ARGUMENTS');
  }
  for (const opts of [{ batchSize: 1, tokenRateLimit: 50 }, { tokenRateLimit: 0 }, { tokenRateLimit: 1.5 }]) {
    const invalid = await api.rank(query, items, { ...options, ...opts });
    assert.equal(invalid.status, 'failed');
    assert.equal(invalid.error.code, 'INVALID_ARGUMENTS');
  }
  const mixed = structuredClone(recipe);
  mixed.judgments.actionable!.state = { note: 'item.summary' };
  const unsupported = await api.run(mixed, { context: { query }, items }, options);
  assert.equal(unsupported.status, 'failed');
  assert.equal(unsupported.error.code, 'INVALID_ARGUMENTS');
  const image = await api.rank(query, [{ type: 'image', source: 'file', path: '/private/fixture.png' }], {
    batchSize: 2, allowFields: ['context.query', 'item.image'], allowImages: ['item.image'], allowImageFiles: ['/private/fixture.png'],
  });
  assert.equal(image.status, 'failed');
  assert.equal(image.error.code, 'INVALID_ARGUMENTS');
  const limited = new Client({ model, allowedFields: ['item.summary'], apiKey() { reads++; return undefined; } });
  const denied = await limited.rank(query, items, options);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  const custom = new Client({ model: 'local', provider: { name: 'local', models: ['local'], capabilities: ['probability'],
    async execute() { throw new Error('Unsupported batching must not silently change the request count'); } } });
  const blocked = await custom.rank(query, items, options);
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.error.code, 'INCOMPATIBLE_MODEL');
  assert.equal(reads, 0);
});

test('a missing answer fails the whole request, never just its first row; only best effort continues', async (t) => {
  for (const mode of ['strict', 'best-effort'] as const) {
    const record = evidence(t);
    let calls = 0;
    const api = client(async () => ++calls === 2 ? answer(0.5) : answer(0.2, 0.3));
    const result = await api.rank(query, candidates(6), { ...options, batchSize: 2, record, mode });
    assert.equal(calls, mode === 'strict' ? 2 : 3);
    assert.ok(result.status === 'failed' || result.status === 'partial');
    const stats = result.status === 'failed' ? result.execution! : result;
    assert.deepEqual(stats.failures.map((r) => [r.id, r.code]), [['local-2', 'INVALID_RESPONSE'], ['local-3', 'INVALID_RESPONSE']]);
    assert.equal(stats.not_started, mode === 'strict' ? 2 : 0);
    assert.equal('items' in result, mode === 'best-effort');
    assert.equal(replay(record).status, 'failed');
    const restored = replay(record, undefined, { allowPartial: true });
    assert.equal(restored.status, 'partial');
    assert.deepEqual(restored.missing.map((r) => r.index), mode === 'strict' ? [2, 3, 4, 5] : [2, 3]);
  }
});

test('mixed scalar bindings preserve per-item score offsets, criteria and distributions', async () => {
  const view = { text: 'item.text', age: 'item.age', open: 'item.open' };
  const questions = { input: { item: { text: 'string', age: 'number', open: 'boolean' } }, judgments: {
    kind: { type: 'choice', question: 'Which?', options: ['guide', 'other'], state: view },
    quality: { type: 'score', question: 'How helpful?', levels: ['Low', 'High'], scale: { min: 2, max: 3 }, state: view },
  } } as const;
  const rows = [{ text: 'A', age: 0, open: false }, { text: 'B', age: 2, open: true }];
  const choice = (guide: number) => ({ type: 'choice', choice: guide > 0.5 ? 'guide' : 'other', confidence: 0.8,
    probabilities: { guide, other: 1 - guide } });
  const score = (score: number) => ({ type: 'score', score, confidence: 0.75, probabilities: { 0: 1 - score, 1: score },
    legend: { 0: 'Low', 1: 'High' } });
  const sent: RequestBody[] = [];
  const api = client(async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ model, usage, answers: { q3: score(0.75), q2: choice(0.8), q0: choice(0.1), q1: score(0.25) } });
  });
  const result = await api.ask(questions, { items: rows }, { batchSize: 2, allowFields: Object.values(view) });
  assert.ok('items' in result, JSON.stringify(result));
  assert.deepEqual(sent[0]!.state, {});
  assert.deepEqual(sent[0]!.questions.q1, { type: 'score', instructions: { question: 'How helpful?', candidate: rows[0] }, criteria: ['Low', 'High'] });
  assert.deepEqual(result.items.map((row) => row.judgments), [{ kind: 'other', quality: 2.25 }, { kind: 'guide', quality: 2.75 }]);
  const details = result.requests[0]!.item_distributions!;
  assert.equal(details[0]!.kind!.probabilities!.guide, 0.1);
  assert.equal(details[1]!.kind!.probabilities!.guide, 0.8);
});

test('safe retry uses the same body once, stream order stays per item, unknown execution is never retried', async () => {
  const seen: string[] = [];
  const events: number[] = [];
  const api = client(async (_, init) => {
    seen.push(String(init?.body));
    if (seen.length === 1) return new Response(null, { status: 429 });
    if (seen.length === 2) throw new Error('response lost');
    return answer(0.7, 0.4);
  });
  const run = await api.check('Relevant?', ['first', 'second', 'third', 'fourth'], {
    batchSize: 2, concurrency: 2, mode: 'best-effort', order: 'input', allowFields: ['item.text'],
    onItem(event) { events.push(event.index); },
  });
  assert.equal(run.status, 'partial');
  assert.equal(seen.length, 3);
  assert.equal(seen[0], seen[2]);
  assert.deepEqual(run.requests.map((r) => r.attempts), [2, 1]);
  assert.deepEqual(run.failures.map((r) => r.code), ['EXECUTION_UNKNOWN', 'EXECUTION_UNKNOWN']);
  assert.deepEqual(events, [0, 1, 2, 3]);
});

test('token budget splits requests and caps concurrent starts across a total deadline', async (t) => {
  const record = evidence(t);
  let calls = 0;
  const api = client(async () => { calls++; return answer(0.1, 0.2); });
  const rows = candidates(6);
  const two = api.previewRank(query, rows.slice(0, 2), options);
  assert.equal(two.status, 'success');
  const tokenRateLimit = two.requests[0]!.estimated_tokens!;
  const opts = { ...options, tokenRateLimit, concurrency: 3 };
  const plan = api.previewRank(query, rows, opts);
  assert.equal(plan.status, 'success');
  assert.deepEqual(plan.requests.map((r) => r.indices), [[0, 1], [2, 3], [4, 5]]);
  const result = await api.rank(query, rows, { ...opts, deadlineMs: 120, record });
  assert.equal(result.status, 'timed_out');
  assert.equal(calls, 1);
  assert.equal(result.execution.succeeded, 2);
  assert.equal(result.execution.not_started, 4);
  const restored = replay(record, undefined, { allowPartial: true });
  assert.equal(restored.status, 'partial');
  assert.deepEqual(restored.missing.map((r) => r.code), Array(4).fill('NOT_STARTED'));
});

test('cancellation marks every member of an in-flight batch but not pending batches', async (t) => {
  const record = evidence(t);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const api = client(async () => {
    if (++calls === 1) return answer(0.4, 0.8);
    started.resolve();
    return new Promise<Response>(() => {});
  });
  const pending = api.rank(query, candidates(6), { ...options, record, batchSize: 2, signal: controller.signal });
  await started.promise;
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.execution.cancelled, 2);
  assert.equal(result.execution.not_started, 2);
  const restored = replay(record, undefined, { allowPartial: true });
  assert.equal(restored.status, 'partial');
  assert.deepEqual(restored.missing.map((r) => r.code), ['CANCELLED', 'CANCELLED', 'NOT_STARTED', 'NOT_STARTED']);
});

test('CLI batch preview matches SDK and rejects invalid settings, repeated flags and export', () => {
  const rows = candidates(3);
  const args = ['rank', query, '--input', '-', '--model', model, '--preview', '--allow-fields', options.allowFields.join(','),
    '--fields', 'summary', '--id-field', 'id', '--return-fields', 'path'];
  function invoke(flags: string[], status: number) {
    const task = spawnSync(process.execPath, ['src/cli/index.ts', ...flags], { input: JSON.stringify(rows), env: {}, encoding: 'utf8' });
    assert.equal(task.status, status, task.stdout || task.stderr);
    return JSON.parse(task.stdout);
  }
  assert.deepEqual(invoke([...args, '--batch-size', '30'], 0), new Client({ model }).previewRank(query, rows, options));
  for (const value of ['0', '1e2', '1.2', 'NaN']) assert.equal(invoke([...args, '--batch-size', value], 2).error.code, 'INVALID_ARGUMENTS');
  invoke([...args, '--batch-size', '2', '--batch-size', '3'], 2);
  assert.equal(invoke(['rank', '--export-recipe', '-', '--batch-size', '3'], 2).error.code, 'INVALID_ARGUMENTS');
  const recipePlan = invoke(['run', 'examples/knowledge-search', '--input', 'examples/knowledge-search/input.json',
    '--model', model, '--preview', '--allow-fields', 'context.query,item.title,item.summary', '--batch-size', '30', '--token-rate-limit', '64000'], 0);
  assert.deepEqual(recipePlan.requests.map((r: { indices: number[] }) => r.indices), [[0, 1, 2]]);
  assert.equal(recipePlan.schedule.token_rate_limit, 64000);
});
