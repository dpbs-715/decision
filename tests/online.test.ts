import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { Client, type Recipe, type Transport } from '../src/sdk/index.ts';
import input from '../examples/knowledge-search/input.json' with { type: 'json' };

const recipe: Recipe = parse(readFileSync('examples/knowledge-search/recipe.yaml', 'utf8'));
const model = 'jev-1.16.0';
const allowFields = ['context.query', 'item.title', 'item.summary'];
const options = { allowFields, idField: 'id', returnFields: ['title', 'path'] };
const rank = { ...options, fields: ['title', 'summary'] };
const candidate = input.items[0]!;
const usage = { input_tokens: 32, output_tokens: 2 };
const answer = (noul: number) => Response.json({ model, usage, answers: { q0: { type: 'noul', noul } } });

function offline(fetch: Transport) {
  return new Client({ model, apiKey: 'fixture-key', fetch });
}

test('preview is credential-free, and matches the actual SDK wire body, not the source object', async () => {
  const requests: unknown[] = [];
  const data = { context: { ...input.context, expected: 'hidden-gold' }, items: input.items.map((row) => ({
    ...row, body: 'hidden-body', apiKey: 'hidden-key', expected: 'hidden-answer',
  })) };
  let credentials = 0;
  const client = new Client({ model, apiKey: () => { credentials++; return 'fixture-key'; },
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
      requests.push(JSON.parse(String(init?.body)));
      return answer([0.63, 0.12, 0.97][requests.length - 1]!);
    },
  });
  const preview = client.preview(recipe, data, options);
  assert.equal(preview.status, 'success');
  assert.equal(credentials, 0);
  assert.equal(requests.length, 0);
  assert.doesNotMatch(JSON.stringify(preview), /hidden-|notes\/|fixture-key/);
  const result = await client.run(recipe, data, options);
  assert.ok('groups' in result, JSON.stringify(result));
  assert.equal(credentials, 1);
  assert.deepEqual(requests, preview.requests.map(({ body }) => body));
  assert.equal(requests.length, 3);
  assert.deepEqual(preview.requests[0]!.body.state, {
    question: data.context.query, title: candidate.title, summary: candidate.summary,
  });
  assert.doesNotMatch(JSON.stringify(requests), /hidden-|notes\/|fixture-key|\"id\"/);
  assert.deepEqual(result.groups.accepted[0]!.fields, { title: input.items[2]!.title, path: input.items[2]!.path });
  assert.equal(result.groups.accepted[0]!.index, 2);
  assert.equal(result.groups.uncertain[0]!.id, 'transactions');
  assert.equal(result.groups.rejected.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /hidden-|fixture-key/);
});

test('preflight does not evaluate a credential getter on preview or denied input', async () => {
  let reads = 0;
  const client = new Client({ model, get apiKey() { reads++; return 'fixture-key'; }, fetch: async () => answer(1) });
  assert.equal(client.preview(recipe, input, options).status, 'success');
  assert.equal((await client.run(recipe, input)).status, 'failed');
  assert.equal(reads, 0);
  assert.equal((await client.run(recipe, input, options)).status, 'success');
  assert.equal(reads, 1);
});

test('selection, return fields, and a credential never grant permission; the entire batch is checked first', async () => {
  let calls = 0;
  const client = offline(async () => { calls++; return answer(1); });
  const noGrant = client.preview(recipe, input);
  assert.equal(noGrant.status, 'failed');
  assert.equal(noGrant.error.code, 'NOT_AUTHORIZED');
  assert.doesNotMatch(JSON.stringify(noGrant), /inventory|isolation|notes\//);
  for (const [data, opts, code] of [
    [input, {}, 'NOT_AUTHORIZED'],
    [input, { ...options, allowFields: ['context.query', 'item.title'] }, 'NOT_AUTHORIZED'],
    [{ ...input, items: [...input.items, candidate] }, options, 'DUPLICATE_ID'],
    [{ ...input, items: [candidate, { id: 'B', title: 'Private', body: 'raw text', path: 'file' }] }, options, 'INVALID_INPUT'],
    [{ ...input, items: [candidate, { ...candidate, id: 'B', summary: { secret: true } }] }, options, 'INVALID_INPUT'],
    [input, { ...options, returnFields: ['apiKey'] }, 'INVALID_FIELD'],
  ] as const) {
    const result = await client.run(recipe, data, opts);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code);
  }
  const limited = new Client({ model, apiKey: 'fixture-key', allowedFields: ['item.title'], fetch: async () => {
    calls++; return answer(1);
  } });
  const denied = await limited.run(recipe, input, options);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  const wrongModel = new Client({ model: 'unknown', apiKey: 'fixture-key', fetch: async () => { calls++; return answer(1); } });
  const unsupported = await wrongModel.run(recipe, input, options);
  assert.equal(unsupported.status, 'failed');
  assert.equal(unsupported.error.code, 'INCOMPATIBLE_MODEL');
  assert.equal(calls, 0);
});

test('rank has no implicit threshold, keeps ties stable, and takes a fresh snapshot on each invocation', async () => {
  const data = structuredClone(input);
  const seen: string[] = [];
  const client = offline(async (_, init) => {
    seen.push(JSON.parse(String(init?.body)).state.title);
    data.items[1]!.title = 'mutated';
    return answer(seen.length === 1 ? 0.01 : 0.4);
  });
  const result = await client.rank(data.context.query, data.items, rank);
  assert.ok('items' in result, JSON.stringify(result));
  assert.deepEqual(result.items.map((row) => row.index), [1, 2, 0]);
  assert.ok(result.items.every((row) => !('decision' in row)));
  assert.deepEqual(seen, input.items.map(({ title }) => title));
  const next = client.previewRank(data.context.query, data.items, rank);
  assert.equal(next.status, 'success');
  assert.equal(next.requests[1]!.body.state.title, 'mutated');
});

test('separate judgment bindings never share private state; scores keep fractional positions', async () => {
  const definition: Recipe = {
    schema_version: '1', name: 'review', version: '1', input: { item: { title: 'string', summary: 'string' } },
    judgments: {
      kind: { type: 'choice', question: 'What kind of note?', options: ['guide', 'other'], state: { title: 'item.title' } },
      quality: { type: 'score', question: 'How actionable is this?', scale: { min: 1, max: 3 },
        levels: ['No steps', 'Some steps', 'Complete instructions'], state: { summary: 'item.summary' } },
    },
  };
  const states: unknown[] = [];
  const client = offline(async (_, init) => {
    const { state, questions } = JSON.parse(String(init?.body));
    states.push(state);
    const [key] = Object.keys(questions);
    const value = 'title' in state ? { type: 'choice', choice: 'guide', confidence: 0.8, probabilities: { guide: 0.9, other: 0.1 } }
      : { type: 'score', score: 1.5, probabilities: { 0: 0, 1: 0.5, 2: 0.5 }, confidence: 0.1,
          legend: { 0: 'No steps', 1: 'Some steps', 2: 'Complete instructions' } };
    return Response.json({ model, usage, answers: { [key!]: value } });
  });
  const result = await client.run(definition, { items: [candidate] }, options);
  assert.ok('items' in result, JSON.stringify(result));
  assert.deepEqual(states, [{ title: candidate.title }, { summary: candidate.summary }]);
  assert.deepEqual(result.items[0]!.judgments, { kind: 'guide', quality: 2.5 });
  const invalid = structuredClone(definition);
  const score = invalid.judgments.quality!;
  if (score.type === 'score') delete score.levels;
  const failure = await client.run(invalid, { items: [candidate] }, options);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.error.code, 'INCOMPATIBLE_MODEL');
  assert.equal(states.length, 2);
});

test('only a known connection failure is retried; unknown execution and bad responses never become negative judgments', async () => {
  let attempts = 0;
  const client = offline(async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('connect', { cause: { code: 'ECONNREFUSED' } });
    return answer(0.9);
  });
  const one = { ...input, items: [candidate] };
  const success = await client.run(recipe, one, options);
  assert.equal(success.status, 'success');
  assert.equal(attempts, 2);
  for (const response of [
    () => { throw new Error('lost private-response'); },
    () => new Response('private-response', { status: 500 }),
    () => Response.json({ model, usage, answers: { wrong: { type: 'noul', noul: 0 } } }),
    () => answer(1.5),
  ]) {
    let calls = 0;
    const failed = await offline(async () => { calls++; return response(); }).run(recipe, one, options);
    assert.equal(calls, 1);
    assert.equal(failed.status, 'failed');
    assert.ok(!('groups' in failed));
    assert.doesNotMatch(JSON.stringify(failed), /private-response|fixture-key/);
  }
});

test('Jev rejects a distribution whose entries cannot form a probability distribution', async () => {
  const client = offline(async () => Response.json({ model, usage, answers: {
    q0: { type: 'choice', choice: 'first', confidence: 0.8, probabilities: { first: 0, second: 0 } },
  } }));
  const result = await client.choose('Which?', 'text', { allowFields: ['item.text'], options: ['first', 'second'] });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_RESPONSE');
});

test('rate limit hints are honored without blindly retrying the whole job', async () => {
  let calls = 0;
  const client = offline(async () => {
    calls++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '90' } });
  });
  const result = await client.run(recipe, input, options);
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'TEMPORARY_FAILURE');
  assert.equal(result.error.retryable, true);
  assert.equal(calls, 1);
});

test('combine only identical views and reject a partial set of answers', async () => {
  const second = { ...recipe.judgments.relevance!, question: 'Does the note contain instructions?' };
  const definition: Recipe = { ...recipe, judgments: { ...recipe.judgments, instructions: second } };
  let calls = 0;
  const client = offline(async (_, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body.questions), ['q0', 'q1']);
    return answer(1);
  });
  const result = await client.run(definition, input, options);
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_RESPONSE');
  assert.equal(calls, 1);
});

test('forbidden input fields cannot be relabeled as permitted state', async () => {
  let calls = 0;
  const client = offline(async () => { calls++; return answer(1); });
  for (const field of ['api_key', 'token', 'expected', 'gold', 'id']) {
    const definition: Recipe = { ...recipe, input: { item: { [field]: 'string' } },
      judgments: { relevance: { type: 'probability', question: 'Relevant?', state: { title: `item.${field}` } } } };
    const result = await client.run(definition, { items: [{ [field]: 'do-not-echo' }] }, { allowFields: [`item.${field}`] });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_FIELD');
    assert.doesNotMatch(JSON.stringify(result), /do-not-echo/);
  }
  assert.equal(calls, 0);
});

test('strict suppresses incomplete decisions; best effort preserves indices and reports failures', async () => {
  for (const mode of ['strict', 'best-effort'] as const) {
    let calls = 0;
    const client = offline(async () => ++calls === 2 ? new Response('', { status: 500 }) : answer(0.95));
    const result = await client.run(recipe, input, { ...options, mode });
    if (mode === 'strict') {
      assert.equal(result.status, 'failed');
      assert.ok(!('groups' in result));
    } else {
      assert.equal(result.status, 'partial');
      assert.ok('groups' in result);
      assert.deepEqual(result.groups.accepted.map((row) => row.index), [0, 2]);
      assert.equal(result.total, 3);
      assert.equal(result.succeeded, 2);
      assert.equal(result.failures[0]!.index, 1);
      assert.equal(result.completeness, 'incomplete');
    }
  }
});

test('a named profile selects a model but cannot grant permissions or redirect credentials', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'decision-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.decision'));
  writeFileSync(join(home, '.decision', 'profiles.json'), JSON.stringify({
    work: { model }, unsafe: { model, baseURL: 'https://other.invalid' },
  }));
  function invoke(profile: string, extra: string[], status: number) {
    const child = spawnSync(process.execPath, ['src/cli/index.ts', 'run', 'examples/knowledge-search',
      '--preview', '--profile', profile, '--input', 'examples/knowledge-search/input.json', ...extra], {
      env: { HOME: home, USERPROFILE: home, TYPESAFE_BASE_URL: 'https://other.invalid' }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(child.status, status, child.stderr || child.stdout);
    return JSON.parse(child.stdout);
  }
  const permissions = ['--allow-fields', allowFields.join(',')];
  assert.equal(invoke('work', [], 4).error.code, 'NOT_AUTHORIZED');
  assert.equal(invoke('unsafe', permissions, 2).error.code, 'INVALID_PROFILE');
  assert.deepEqual(invoke('work', permissions, 0).target, {
    provider: 'typesafe', model, endpoint: 'https://api.typesafe.ai/v1/systemone',
  });
});

test('CLI rank and run preview use the same policy as SDK and never need a key', () => {
  const run = (args: string[], data: unknown, status: number) => {
    const child = spawnSync(process.execPath, ['src/cli/index.ts', ...args, '--model', model, '--input', '-'], {
      env: { HOME: join(tmpdir(), 'decision-empty-home-' + process.pid) }, input: JSON.stringify(data), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(child.status, status, child.stderr || child.stdout);
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  };
  const common = ['--allow-fields', allowFields.join(','), '--id-field', 'id', '--return-fields', 'title,path'];
  const client = new Client({ model });
  const args = ['run', 'examples/knowledge-search'];
  assert.deepEqual(run([...args, '--preview', ...common], input, 0), client.preview(recipe, input, options));
  assert.equal(run([...args, '--preview'], input, 4).error.code, 'NOT_AUTHORIZED');
  assert.equal(run([...args, ...common], input, 2).error.code, 'INVALID_ARGUMENTS');
  assert.equal(run([...args, '--execute', ...common], input, 4).error.code, 'MISSING_CREDENTIAL');
  assert.deepEqual(run(['rank', input.context.query, '--fields', 'title,summary', '--preview', ...common], input.items, 0),
    client.previewRank(input.context.query, input.items, rank));
});
