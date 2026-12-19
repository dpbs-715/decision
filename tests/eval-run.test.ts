import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { Client, inputFingerprint, replay, scoreDataset, type EvaluationDataset, type Provider, type Recipe } from '../src/sdk/index.ts';
import * as sdk from '../src/sdk/index.ts';

const recipe: Recipe = parse(readFileSync('examples/knowledge-search/recipe.yaml', 'utf8'));
const items = ['A', 'B', 'C'].map((title) => ({ id: title, title, summary: 'Synthetic', private: 'do-not-send' }));
const dataset: EvaluationDataset = {
  schema_version: '1', split: 'holdout', items, cases: [
    { id: 'one', name: 'local-only', context: { query: 'First question' }, expected: { relevance: { B: 12345 }, complete: true } },
    { id: 'two', context: { query: 'Second question' } },
  ],
};
const gold = [{ id: 'two', relevant_ids: [] }];
const allowFields = ['context.query', 'item.title', 'item.summary'];
const options = { allowFields, gold, concurrency: 3, scoring: { gates: { minimum: { 'hit@1': 1, no_match_accuracy: 1 } } } };
function client(execute: Provider['execute']) {
  return new Client({ model: 'test', provider: { name: 'fixture', models: ['test'], capabilities: ['probability', 'choice', 'score'], execute } });
}
const answer = (value: string | number) => ({ status: 'success', answers: { q0: { value } } } as const);
function evidence(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-eval-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'evidence.jsonl');
}

test('one plan isolates references, projects per case and round-trips complete judgments under a new policy', async (t) => {
  const record = evidence(t);
  const bodies: unknown[] = [];
  const first = Promise.withResolvers<void>();
  const model = client(async (request) => {
    bodies.push(request);
    const { question, title } = request.state;
    if (question === 'Second question') return answer(0.5);
    if (title === 'A') await first.promise;
    else first.resolve();
    return answer(title === 'A' ? 0.8 : 0.9);
  });
  const plan = model.previewEvaluation(recipe, dataset, options);
  assert.equal(plan.status, 'success');
  assert.equal(plan.total, 6);
  assert.deepEqual(plan.requests.map((row) => row.index), [0, 1, 2, 3, 4, 5]);
  assert.doesNotMatch(JSON.stringify(plan), /12345|local-only|do-not-send|relevant_ids|expected/);
  assert.equal(bodies.length, 0);
  const result = await model.evaluate(recipe, dataset, { ...options, record });
  assert.equal(result.status, 'success');
  assert.deepEqual(bodies, plan.requests.map((row) => row.body));
  assert.equal(result.gate.status, 'passed');
  assert.equal(result.score.metrics['raw_hit@1']!.value, 1);
  assert.equal(result.score.metrics.no_match_accuracy!.value, 1);
  assert.equal(result.score.split, 'holdout');
  const text = readFileSync(record, 'utf8');
  assert.doesNotMatch(text, /12345|expected|gold|local-only|do-not-send|First question|Second question|Synthetic/);
  assert.equal(text.trim().split('\n').length, 8);
  assert.equal(replay(record).status, 'failed'); // Never merge separate queries into one ranking.
  const predictions = sdk.replayEvaluation(record);
  assert.equal(predictions.status, 'success');
  assert.deepEqual(predictions.predictions, [
    { id: 'one', input_fingerprint: inputFingerprint({ context: { query: 'First question' }, items }), ranked_ids: ['B', 'C'], raw_ranked_ids: ['B', 'C', 'A'] },
    { id: 'two', input_fingerprint: inputFingerprint({ context: { query: 'Second question' }, items }), ranked_ids: [], raw_ranked_ids: ['A', 'B', 'C'] },
  ]);
  assert.deepEqual(scoreDataset(dataset, predictions.predictions, gold, options.scoring), result.score);
  assert.deepEqual(sdk.scoreEvidence(record, gold, { dataset, scoring: options.scoring }), result.score);
  assert.equal(sdk.scoreEvidence(record, gold, { dataset: { ...dataset, split: 'development' } }).status, 'failed');
  assert.equal(sdk.scoreEvidence(record, gold, { dataset: { ...dataset, items: items.toReversed() } }).status, 'failed');
  assert.equal(sdk.scoreEvidence(record, [{ id: 'one', relevant_ids: ['unlisted'] }]).status, 'failed');
  const changed: Recipe = { ...recipe, decision: { mode: 'boolean', when: { relevance: { accept: { gte: 0.95 } } } } };
  const reranked = sdk.replayEvaluation(record, changed);
  assert.equal(reranked.status, 'success');
  assert.deepEqual(reranked.predictions[0], { ...predictions.predictions[0], ranked_ids: [] });
  const incompatible = structuredClone(recipe);
  incompatible.judgments.relevance!.question = 'Different instructions';
  assert.equal(sdk.replayEvaluation(record, incompatible).status, 'failed');
  assert.equal(bodies.length, 6);
  writeFileSync(record, text.replace('"one"', '"edited"'));
  assert.equal(sdk.replayEvaluation(record, undefined, { allowPartial: true }).status, 'failed');
});

test('validate the entire dataset, output contract, baseline, permissions and record before any request', async (t) => {
  const record = evidence(t);
  let calls = 0;
  const model = client(async () => { calls++; return answer(0.9); });
  const args = { ...options, record };
  const second = dataset.cases[1]!;
  const badCases = [dataset.cases[0]!, { ...second, context: {} }];
  for (const result of [
    await model.runEvaluation(recipe, dataset, { allowFields }),
    await model.evaluate(recipe, { ...dataset, cases: badCases }, args),
    await model.evaluate(recipe, { ...dataset, cases: [second, second] }, args),
    await model.evaluate(recipe, dataset, { ...args, allowFields: ['item.title'] }),
    await model.evaluate(recipe, dataset, { ...args, gold: [{ id: 'one', relevant_ids: ['A'] }] }),
    await model.evaluate(recipe, dataset, { ...args, gold: [{ id: 'two', relevant_ids: ['unknown'] }] }),
    await model.evaluate(recipe, dataset, { ...args, gold: [{ id: 'two', decision: 'accepted' }] }),
    await model.evaluate(recipe, dataset, { ...args, scoring: { k: [0] } }),
    await model.evaluate(recipe, dataset, { ...args, baseline: {} as sdk.ScoreReport }),
    await model.evaluate(recipe, dataset, { ...args, prediction: 'decision' }),
  ]) assert.equal(result.status, 'failed');
  assert.equal(existsSync(record), false);
  writeFileSync(record, 'existing');
  const error = await model.runEvaluation(recipe, dataset, { allowFields, record });
  assert.equal(error.status, 'failed');
  assert.equal(error.error.code, 'RECORD_FAILED');
  assert.equal(readFileSync(record, 'utf8'), 'existing');
  assert.equal(calls, 0);
});

test('preview and standalone generation do not interpret inline answers, and scoring validates them before execution', async (t) => {
  const record = evidence(t);
  const wrong = { ...dataset, cases: dataset.cases.map((row) => ({ ...row, expected: { choice: 'private-label' } })) };
  let calls = 0;
  const model = client(async () => { calls++; return answer(1); });
  const preview = model.previewEvaluation(recipe, dataset, { allowFields });
  assert.equal(preview.status, 'success');
  assert.deepEqual(model.previewEvaluation(recipe, wrong, { allowFields }), preview);
  const rejected = await model.evaluate(recipe, wrong, { allowFields, record });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.error.code, 'ANSWER_TYPE_MISMATCH');
  assert.equal(calls, 0);
  const run = await model.runEvaluation(recipe, wrong, { allowFields, record });
  assert.equal(run.status, 'success');
  assert.equal(calls, 6);
  assert.doesNotMatch(readFileSync(record, 'utf8'), /private-label/);
  const header = JSON.parse(readFileSync(record, 'utf8').split('\n')[0]!);
  assert.notEqual(header.version, 1, 'older single-run readers must reject multi-case data');
});

test('preflight freezes the inputs, external answers and gates for the duration of a run', async () => {
  const source = structuredClone(items);
  const answers = [{ id: 'two', relevant_ids: ['A'] }];
  const scoring = { gates: { minimum: { 'hit@1': 1 } } };
  const model = client(async ({ state }) => {
    source[0]!.title = 'mutated';
    answers[0]!.relevant_ids[0] = 'B';
    scoring.gates.minimum['hit@1'] = 0;
    return answer(state.title === 'A' ? 1 : 0);
  });
  const result = await model.evaluate(recipe, { ...dataset, items: source }, { allowFields, gold: answers, scoring });
  assert.equal(result.status, 'success');
  assert.equal(result.score.metrics['hit@1']!.value, 0.5);
  assert.equal(result.gate.status, 'failed');
  assert.equal(result.score.cases[1]!.input_fingerprint, inputFingerprint({ context: { query: 'Second question' }, items }));
});

test('single-request timeouts remain distinguishable from ordinary failures in live and recovered scores', async (t) => {
  const record = evidence(t);
  const model = client(async ({ state }) => state.question === 'First question' ? answer(1) : new Promise(() => {}));
  const result = await model.evaluate(recipe, dataset, { ...options, record, mode: 'best-effort', timeoutMs: 30 });
  assert.equal(result.status, 'partial');
  assert.equal(result.score.counts.timed_out, 1);
  assert.equal(result.score.cases[1]!.error_code, 'REQUEST_TIMEOUT');
  assert.deepEqual(sdk.scoreEvidence(record, gold, { dataset, scoring: options.scoring, allowPartial: true }), result.score);
});

test('best effort never scores a truncated ranking as a valid empty result', async (t) => {
  const record = evidence(t);
  const model = client(async ({ state }) => state.title === 'B' && state.question === 'Second question'
    ? { status: 'failed', code: 'REQUEST_REJECTED' } : answer(0.5));
  const result = await model.evaluate(recipe, dataset, { ...options, record, mode: 'best-effort' });
  assert.equal(result.status, 'partial');
  assert.equal(result.execution.succeeded, 5);
  assert.equal(result.score.counts.failed, 1);
  assert.equal(result.score.metrics.no_match_accuracy!.value, null);
  assert.equal(result.score.metrics.execution_coverage!.value, 0.5);
  assert.equal(sdk.replayEvaluation(record).status, 'failed');
  const recovered = sdk.replayEvaluation(record, undefined, { allowPartial: true });
  assert.equal(recovered.status, 'partial');
  assert.deepEqual(scoreDataset(dataset, recovered.predictions, gold, options.scoring), result.score);
});

test('the dataset shares one deadline and cancellation never starts another request', async () => {
  let calls = 0;
  const controller = new AbortController();
  const model = client(async () => { if (++calls === 2) controller.abort(); return answer(1); });
  const single = { ...dataset, items: items.slice(1, 2) };
  const result = await model.evaluate(recipe, single, { ...options, concurrency: 1, rateLimit: 1, deadlineMs: 80 });
  assert.equal(result.status, 'timed_out');
  assert.equal(result.execution.succeeded, 1);
  assert.equal(result.execution.not_started, 1);
  assert.equal(calls, 1);
  const stopped = await model.evaluate(recipe, dataset, { ...options, concurrency: 1, signal: controller.signal });
  assert.equal(stopped.status, 'cancelled');
  assert.equal(calls, 2);
});

test('one-item cases support decisions, choices, labels and scores without deriving the task from Gold', async () => {
  const one: EvaluationDataset = { schema_version: '1', split: 'development', cases: [{ id: 'x', items: [{ text: 'Example' }] }] };
  const state = { text: 'item.text' };
  const check: Recipe = { schema_version: '1', name: 'test', version: '1', input: { item: { text: 'string' } },
    judgments: { p: { type: 'probability', question: 'Useful?', state } } };
  const when = { p: { accept: { gte: 0.7 } } };
  const scalar = { allowFields: ['item.text'] };
  const results = [
    await client(async () => answer(0.9)).evaluate({ ...check, decision: { mode: 'boolean', when } }, one,
      { ...scalar, gold: [{ id: 'x', decision: 'accepted' }] }),
    await client(async () => answer(0.9)).evaluate({ ...check, decision: { mode: 'multiple', rules: [{ label: 'tag', when }] } }, one,
      { ...scalar, gold: [{ id: 'x', labels: ['tag'] }] }),
    await client(async () => answer('cat')).evaluate({ ...check, judgments: { animal: { type: 'choice', question: 'Animal?', options: ['cat', 'dog'], state } } }, one,
      { ...scalar, gold: [{ id: 'x', choice: 'cat' }] }),
    await client(async () => answer(3)).evaluate({ ...check, judgments: { rating: { type: 'score', question: 'Rating?', scale: { min: 1, max: 5 }, state } } }, one,
      { ...scalar, gold: [{ id: 'x', score: [2, 4] }] }),
  ];
  for (const result of results) {
    assert.equal(result.status, 'success');
    assert.equal(result.score.metrics.accuracy!.value, 1);
  }
});
