import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { Client, check, replay, type Provider, type ProviderRequest, type Recipe } from '../src/sdk/index.ts';
import issue from '../examples/issue-triage/input.json' with { type: 'json' };

const model = 'review-v1';
const opts = { allowFields: ['item.text'] };
const questions = parse(readFileSync('examples/issue-triage/questions.yaml', 'utf8'));
const provider = (execute: Provider['execute']): Provider => ({
  name: 'review', models: [model], capabilities: ['probability', 'choice', 'score'], execute,
});
function evidence(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-provider-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'run.jsonl');
}

test('provider sees only approved state and typed questions, not IDs, rules, answers, or return fields', async (t) => {
  const requests: ProviderRequest[] = [];
  const record = evidence(t);
  const client = new Client({ model, provider: provider(async (request, { signal, timeoutMs }) => {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(timeoutMs, 500);
    requests.push(request);
    if ('title' in request.state) {
      assert.equal(request.questions.q0!.type, 'probability');
      assert.equal(request.questions.q1!.type, 'choice');
      return { status: 'success', model: 'review-2026', answers: { q0: { value: 0.9 }, q1: { value: 'server' } },
        usage: { input_tokens: 12, output_tokens: null } };
    }
    const question = request.questions.q0!;
    assert.equal(question.type, 'score');
    assert.deepEqual(question.scale, { min: 1, max: 3 });
    return { status: 'success', model: 'review-2026', answers: { q0: { value: 2.5 } } };
  }) });
  const input = { items: [{ ...issue.items[0]!, id: 'opaque-id', gold: 'secret-gold', body: 'secret-body' }] };
  const options = { timeoutMs: 500, allowFields: ['item.title', 'item.summary'], idField: 'id', returnFields: ['path'] };
  const preview = client.previewAsk(questions, input, options);
  assert.equal(preview.status, 'success');
  assert.equal(preview.target.provider, 'review');
  assert.equal(preview.target.model, model);
  assert.equal(requests.length, 0);
  const result = await client.ask(questions, input, { ...options, record });
  assert.ok('items' in result, JSON.stringify(result));
  assert.equal(result.provider, 'review');
  assert.deepEqual(result.items[0]!.judgments, { slow: 0.9, layer: 'server', impact: 2.5 });
  assert.equal(result.items[0]!.fields!.path, issue.items[0]!.path);
  assert.deepEqual(result.requests[0]!.usage, { input_tokens: 12, output_tokens: null });
  assert.equal(result.requests[1]!.usage, undefined);
  assert.equal(result.requests[0]!.distributions, undefined);
  assert.deepEqual(requests, preview.requests.map(({ body }) => body));
  assert.deepEqual(Object.keys(requests[1]!.state), ['summary']);
  assert.doesNotMatch(JSON.stringify(requests), /opaque-id|secret-|issues\/1|item\.title|allowFields|decision|jev-/);
  assert.doesNotMatch(readFileSync(record, 'utf8'), /secret-|issues\/1|eight seconds/);
  const offline = replay(record);
  assert.ok('items' in offline, JSON.stringify(offline));
  assert.equal(offline.provider, 'review');
  assert.deepEqual(offline.actual_models, ['review-2026']);
  assert.deepEqual(offline.items[0]!.judgments, result.items[0]!.judgments);
  assert.equal(requests.length, 2);
});

test('unsupported models, questions, limits and denied fields fail before provider calls or evidence creation', async (t) => {
  const record = evidence(t);
  let calls = 0;
  const custom = provider(async () => { calls++; throw Error('unexpected provider call'); });
  const limited: Provider = { ...custom, capabilities: ['probability'] };
  const client = new Client({ model, provider: limited });
  const invalid = await client.ask(questions, issue, { allowFields: ['item.title', 'item.summary'], record });
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.error.code, 'INCOMPATIBLE_MODEL');
  const denied = await check({ model, provider: custom, allowedFields: [] }, 'Slow?', 'private-text', { ...opts, record });
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.doesNotMatch(JSON.stringify(denied), /private-text/);
  const unsupported = await check({ model: 'wrong', provider: custom }, 'Slow?', 'text', { ...opts, record });
  assert.equal(unsupported.status, 'failed');
  assert.equal(unsupported.error.code, 'INCOMPATIBLE_MODEL');
  const oversized = await check({ model, provider: { ...custom, maxRequestBytes: 200 } }, 'Slow?', ['ok', 'x'.repeat(500)], { ...opts, record });
  assert.equal(oversized.status, 'failed');
  assert.equal(oversized.error.code, 'INPUT_TOO_LARGE');
  const forbidden = client.preview({ ...questions, schema_version: '1', name: 'bad', version: '1', provider: 'untrusted' }, issue, opts);
  assert.equal(forbidden.status, 'failed');
  assert.equal(forbidden.error.code, 'INVALID_RECIPE');
  assert.ok(!existsSync(record));
  assert.equal(calls, 0);
});

test('custom providers never inherit TypeSafe credentials, transport, or identity', async () => {
  let touched = false;
  const custom = provider(async () => { touched = true; throw Error('unexpected'); });
  for (const config of [
    { model, provider: { ...custom, name: 'typesafe' } },
    { model, provider: custom, apiKey: () => { touched = true; return 'private-key'; } },
    { model, provider: custom, get apiKey() { touched = true; return 'private-key'; } },
    { model, provider: custom, fetch: async () => { touched = true; return new Response(); } },
    { model, provider: 'module-path' }, { model: 'jev-1.16.0', provider: null },
  ]) {
    const result = await Reflect.construct(Client, [config]).check('Slow?', 'text', opts);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_PROVIDER');
  }
  assert.equal(touched, false);
});

test('strict response validation and stable errors do not expose custom response contents', async () => {
  for (const output of [
    { status: 'success', answers: {} },
    { status: 'success', answers: { wrong: { value: 0.4 } } },
    { status: 'success', answers: { q0: { value: 0.4 }, q1: { value: 1 } } },
    { status: 'success', answers: { q0: { value: 'private-body' } } },
    { status: 'success', answers: { q0: { value: 1.1 } } },
    { status: 'success', answers: { q0: { value: null } } },
    { status: 'success', answers: { q0: { value: 0.9 } }, usage: { input_tokens: -1, output_tokens: 0 } },
    { status: 'failed', code: 'private-body', message: 'private-body' },
  ]) {
    const result = await check({ model, provider: provider(async () => JSON.parse(JSON.stringify(output))) }, 'Slow?', 'text', opts);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_RESPONSE');
    assert.doesNotMatch(JSON.stringify(result), /private-body/);
  }
});

test('optional distributions are complete and normalized; confidence alone is not a probability', async () => {
  const options = { ...opts, options: ['first', 'second'] };
  for (const probabilities of [{ first: 0, second: 0 }, { first: 0.9, second: 0.8 }, { first: 1 }, { first: 1, second: -0.1 }]) {
    const client = new Client({ model, provider: provider(async () => ({ status: 'success', answers: {
      q0: { value: 'first', probabilities: { ...probabilities } as Record<string, number> },
    } })) });
    const result = await client.choose('Which?', 'text', options);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_RESPONSE');
  }
  const client = new Client({ model, provider: provider(async () => ({ status: 'success', answers: {
    q0: { value: 'first', confidence: 0.2 },
  } })) });
  const choice = await client.choose('Which?', 'text', options);
  assert.equal(choice.status, 'success');
  assert.deepEqual(choice.requests[0]!.distributions!.choice, { confidence: 0.2 });
});

test('an omitted model version stays unknown in offline evidence instead of becoming the requested ID', async (t) => {
  const record = evidence(t);
  const client = new Client({ model, provider: provider(async () => ({ status: 'success', answers: { q0: { value: 0.6 } } })) });
  const result = await client.check('Slow?', 'text', { ...opts, record });
  assert.equal(result.status, 'success');
  const replayed = replay(record);
  assert.equal(replayed.status, 'success');
  assert.equal(replayed.model, model);
  assert.deepEqual(replayed.actual_models, [null]);
});

test('a provider supplies scores on the declared scale, including scales unsupported by Jev', async () => {
  const recipe: Recipe = { schema_version: '1', name: 'custom', version: '1', input: { item: { text: 'string' } },
    judgments: { points: { type: 'score', question: 'How severe?', scale: { min: 10, max: 100 }, state: { text: 'item.text' } } },
    decision: { mode: 'boolean', when: { points: { accept: { gte: 80 } } } } };
  const client = new Client({ model, provider: provider(async () => ({ status: 'success', answers: { q0: { value: 80.5 } } })) });
  const result = await client.run(recipe, { items: [{ text: 'slow' }] }, opts);
  assert.ok('groups' in result);
  assert.equal(result.groups.accepted[0]?.judgments.points, 80.5);
  assert.equal(result.requests[0]!.model, null);
});

test('an injected provider uses the simulation policy and is not invoked during replay', async (t) => {
  const record = evidence(t);
  let calls = 0;
  const custom = provider(async ({ questions, state }) => {
    calls++;
    assert.deepEqual(Object.keys(questions), ['q0']);
    return { status: 'success', answers: { q0: { value: state.title === 'first' ? 0.9 : 0.7 } } };
  });
  const client = new Client({ model, provider: custom });
  const recipe = parse(readFileSync('examples/knowledge-search/recipe.yaml', 'utf8'));
  const input = { context: { query: 'delay' }, items: ['second', 'first'].map((title) => ({ title, summary: 'details' })) };
  const result = await client.run(recipe, input, { record, allowFields: ['context.query', 'item.title', 'item.summary'] });
  assert.ok('groups' in result);
  const simulated = client.simulate(recipe, [{ judgments: { relevance: 0.7 } }, { judgments: { relevance: 0.9 } }]);
  assert.ok('groups' in simulated);
  assert.deepEqual(result.groups, simulated.groups);
  recipe.decision.when.relevance.accept.gte = 0.8;
  const changed = client.replay(record, recipe);
  assert.ok('groups' in changed);
  assert.equal(changed.groups.uncertain[0]?.index, 0);
  assert.equal(calls, 2);
});

test('expected failures participate in best effort; exceptions from host code remain exceptions', async () => {
  const custom = provider(async ({ state }) => state.text === 'first'
    ? { status: 'failed', code: 'EXECUTION_UNKNOWN' }
    : { status: 'success', answers: { q0: { value: 0.8 } } });
  const result = await check({ model, provider: custom }, 'Slow?', ['first', 'second'], { ...opts, mode: 'best-effort' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.failures, [{ index: 0, code: 'EXECUTION_UNKNOWN' }]);
  assert.ok('items' in result);
  assert.equal(result.items[0]!.index, 1);
  const thrown = new Error('host bug');
  await assert.rejects(check({ model, provider: provider(async () => { throw thrown; }) }, 'Slow?', 'text', opts), thrown);
});

test('custom attempts are isolated, retried only when explicitly safe and bounded by cancellation and timeout', async () => {
  let attempts = 0;
  const custom = provider(async (request) => {
    attempts++;
    assert.equal(request.state.text, 'text');
    if (attempts === 1) {
      Object.assign(request.state, { text: 'mutated' });
      return { status: 'failed', code: 'TEMPORARY_FAILURE' };
    }
    return { status: 'success', answers: { q0: { value: 0.8 } } };
  });
  const result = await check({ model, provider: custom }, 'Slow?', 'text', opts);
  assert.equal(result.status, 'success');
  assert.equal(result.requests[0]!.attempts, 2);
  const started = Promise.withResolvers<AbortSignal>();
  const blocked = provider(async (_, { signal }) => { started.resolve(signal); return new Promise(() => {}); });
  const controller = new AbortController();
  const pending = check({ model, provider: blocked }, 'Slow?', 'text', { ...opts, signal: controller.signal });
  const signal = await started.promise;
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.ok(signal.aborted);
  const timeout = await check({ model, provider: blocked }, 'Slow?', 'text', { ...opts, timeoutMs: 25 });
  assert.equal(timeout.status, 'failed');
  assert.equal(timeout.error.code, 'REQUEST_TIMEOUT');
  assert.equal(timeout.execution?.requests[0]?.attempts, 1);
});
