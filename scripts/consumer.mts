// Compiled and run outside the checkout against the actual installed tarball.
import assert from 'node:assert/strict';
import {
  Client, compareReports, exportRecipe, replay, scoreEvidence, simulate,
  type EvaluationDataset, type EvaluationOptions, type ImageInput, type Provider, type Recipe, type RunOptions,
} from '@decision-cli/decision';
import schema from '@decision-cli/decision/schemas/recipe.v1.json' with { type: 'json' };

assert.equal(schema.$id, 'urn:decision:recipe:1');
const exported = exportRecipe({ command: 'check', question: 'Is it useful?', options: { threshold: 0.7 } });
assert.equal(exported.status, 'success');
const recipe: Recipe = exported.recipe;
const input = { items: [{ text: 'synthetic input' }] };
const options: RunOptions = { allowFields: ['item.text'] };
const automatic: RunOptions = { ...options, batchSize: 'auto', concurrency: 'auto' };
const planned = new Client({ model: 'jev-1.16.0' }).preview(recipe, { items: Array(101).fill(input.items[0]) }, automatic);
assert.equal(planned.status, 'success');
assert.equal(planned.schedule.batch_size, 50);
assert.equal(planned.schedule.concurrency, 8);
assert.equal(planned.schedule.effective_concurrency, 3);
assert.deepEqual(planned.requests.map(r => r.indices?.length), [50, 50, 1]);
let requests = 0;
const provider: Provider = {
  name: 'fixture', models: ['demo'], capabilities: ['probability'],
  async execute({ state }) {
    requests++;
    assert.deepEqual(state, { text: 'synthetic input' });
    return { status: 'success', answers: { q0: { value: 0.75 } } };
  },
};
const client = new Client({ model: 'demo', provider });
assert.equal(client.preview(recipe, input, options).status, 'success');
assert.equal((await client.run(recipe, input, { ...options, signal: AbortSignal.abort() })).status, 'cancelled');
const invalid: ImageInput = { type: 'image', source: 'bytes', data: new Uint8Array() };
assert.equal(client.previewCheck('Match?', invalid, { allowFields: ['item.image'] }).status, 'failed');
assert.equal(requests, 0);
const executed = await client.run(recipe, input, { ...options, record: 'run.jsonl' });
const simulated = simulate(recipe, { judgments: { probability: 0.75 } });
const restored = replay('run.jsonl');
assert.ok('groups' in executed && 'groups' in simulated && 'groups' in restored);
assert.equal(executed.groups.accepted.length, 1);
assert.deepEqual(executed.groups, simulated.groups);
assert.deepEqual(restored.groups, simulated.groups);
const dataset: EvaluationDataset = { schema_version: '1', split: 'development', cases: [{ id: 'one', ...input }] };
const gold = [{ id: 'one', decision: 'accepted' }] as const;
const scoring: EvaluationOptions = { gates: { minimum: { accuracy: 1 } } };
const result = await client.evaluate(recipe, dataset, { ...options, gold, scoring, record: 'eval.jsonl' });
assert.equal(result.status, 'success');
assert.equal(result.gate.status, 'passed');
const rescored = scoreEvidence('eval.jsonl', gold, { scoring });
assert.equal(rescored.status, 'success');
assert.deepEqual(rescored, result.score);
const comparison = compareReports(result.score, rescored, { max_regressions: { accuracy: 0 } });
assert.equal(comparison.status, 'success');
assert.equal(comparison.gate.status, 'passed');
assert.equal(requests, 2);
