import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { Client, ask, check, choose, classify, rank, replay, run, score as rate, type RequestBody, type Transport } from '../src/sdk/index.ts';
import input from '../examples/issue-triage/input.json' with { type: 'json' };

const model = 'jev-1.16.0';
const text = 'The API is slow.';
const access = { allowFields: ['item.text'] };
const yes = 'The report mentions a delay.';
const no = 'The report describes a different issue.';
const question = 'Is the response slow?';
const definitions = parse(readFileSync('examples/issue-triage/questions.yaml', 'utf8'));
const labels = parse(readFileSync('examples/issue-triage/labels.yaml', 'utf8')).labels;
const usage = { input_tokens: 10, output_tokens: 2 };
const noul = (noul: number) => ({ type: 'noul', noul });
const choice = { type: 'choice', choice: 'server', confidence: 0.8, probabilities: { client: 0.1, server: 0.9 } };
const levels = ['Not delayed', 'Delayed', 'Blocked'];
const score = { type: 'score', score: 1.5, probabilities: { 0: 0, 1: 0.5, 2: 0.5 }, confidence: 0.3,
  legend: { 0: levels[0], 1: levels[1], 2: levels[2] } };

function mock(responses: Record<string, unknown>[]) {
  const requests: RequestBody[] = [];
  const fetch: Transport = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ model, usage, answers: responses[requests.length - 1] });
  };
  const client = new Client({ model, apiKey: 'fixture-key', fetch });
  return { client, requests };
}

function cli(args: string[], data: unknown = text, status = 0) {
  const child = spawnSync(process.execPath, ['src/cli/index.ts', ...args, '--model', model, '--preview'], {
    input: JSON.stringify(data), env: { HOME: join(tmpdir(), 'decision-empty-home-' + process.pid) }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr || child.stdout);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}
const stdin = ['--input', '-', '--allow-fields', 'item.text'];

test('check preserves raw probabilities unless a decision was requested; the SDK and CLI preview the same request', async () => {
  const { client, requests } = mock([{ q0: noul(0.63) }, { q0: noul(0.7) }, { q0: noul(0.63) }]);
  const opts = { ...access, criteria: { true: yes, false: no } };
  const plan = client.previewCheck(question, text, opts);
  assert.equal(plan.status, 'success');
  assert.deepEqual(cli(['check', question, '--yes', yes, '--no', no, ...stdin]), plan);
  assert.equal(requests.length, 0);
  const raw = await client.check(question, text, opts);
  assert.ok('items' in raw);
  assert.deepEqual(raw.items[0]?.judgments, { probability: 0.63 });
  assert.ok(!('decision' in raw.items[0]!));
  assert.deepEqual(requests[0], plan.requests[0]!.body);
  assert.deepEqual(requests[0]!.questions.q0, { type: 'noul', instructions: question, criteria: opts.criteria });
  assert.deepEqual(requests[0]!.state, { text });
  const single = await client.check(question, text, { ...access, threshold: 0.7 });
  assert.ok('groups' in single);
  assert.equal(single.groups.accepted.length, 1);
  const dual = await client.check(question, text, { ...access, accept: 0.7, reject: 0.3 });
  assert.ok('groups' in dual);
  assert.equal(dual.groups.uncertain.length, 1);
});

test('choose returns the selected option and optional independent existence probability', async () => {
  const { client, requests } = mock([{ q0: choice, q1: noul(0.12) }]);
  const opts = { ...access, options: ['client', 'server'], exists: 'Is a layer identified?' };
  const plan = client.previewChoose('Which layer?', text, opts);
  assert.deepEqual(cli(['choose', 'Which layer?', '--options', 'client,server', '--exists', opts.exists, ...stdin]), plan);
  const result = await client.choose('Which layer?', text, opts);
  assert.ok('items' in result);
  assert.deepEqual(result.items[0]!.judgments, { choice: 'server', exists: 0.12 });
  assert.deepEqual(result.requests[0]!.distributions?.choice?.probabilities, choice.probabilities);
  assert.equal(requests.length, 1);
});

test('score keeps zero-based fractional values and repeated level order', async () => {
  const { client } = mock([{ q0: score }]);
  const plan = client.previewScore('How disruptive?', text, { ...access, levels });
  assert.equal(plan.status, 'success');
  assert.deepEqual(cli(['score', 'How disruptive?', ...levels.flatMap((level) => ['--level', level]), ...stdin]), plan);
  assert.deepEqual(plan.requests[0]!.body.questions.q0!.criteria, levels);
  const result = await client.score('How disruptive?', text, { ...access, levels, threshold: 1.5 });
  assert.ok('groups' in result);
  assert.equal(result.groups.accepted[0]!.judgments.score, 1.5);
});

test('classify keeps simultaneous matches and uncertainty, or just raw probabilities without a rule', async () => {
  const batch = { q0: noul(0.85), q1: noul(0.9), q2: noul(0.42) };
  const { client, requests } = mock([batch, batch]);
  const options = { ...access, labels, accept: 0.7, reject: 0.3 };
  const plan = client.previewClassify(text, options);
  assert.equal(plan.status, 'success');
  assert.deepEqual(cli(['classify', '--criteria', 'examples/issue-triage/labels.yaml', '--accept', '0.7', '--reject', '0.3', ...stdin]), plan);
  const result = await client.classify(text, options);
  assert.ok('multiple' in result);
  assert.equal(result.multiple.performance!.accepted.length, 1);
  assert.equal(result.multiple.backend!.accepted.length, 1);
  assert.equal(result.multiple.security!.uncertain.length, 1);
  const raw = await client.classify(text, { ...access, labels: Object.keys(labels) });
  assert.ok('items' in raw);
  assert.deepEqual(raw.items[0]!.judgments, { performance: 0.85, backend: 0.9, security: 0.42 });
  assert.equal(requests.length, 2);
});

test('ask batches only identical state bindings; no recipe metadata, implicit fields, or data in the record', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-ask-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'ask.jsonl');
  const impact = { ...score, legend: Object.fromEntries(definitions.judgments.impact.levels.entries()) };
  const layer = { ...choice, probabilities: { ...choice.probabilities, unknown: 0 } };
  const { client, requests } = mock([{ q0: noul(0.8), q1: layer }, { q0: impact }]);
  const opts = { allowFields: ['item.title', 'item.summary'], idField: 'id', returnFields: ['path'] };
  const plan = client.previewAsk(definitions, input, opts);
  assert.equal(plan.status, 'success');
  assert.deepEqual(cli(['ask', 'examples/issue-triage/questions.yaml', '--input', '-', '--allow-fields', 'item.title,item.summary',
    '--id-field', 'id', '--return-fields', 'path'], input), plan);
  const result = await client.ask(definitions, input, { ...opts, record });
  assert.ok('items' in result, JSON.stringify(result));
  assert.deepEqual(result.items[0]!.judgments, { slow: 0.8, layer: 'server', impact: 2.5 });
  assert.deepEqual(result.items[0]!.fields, { path: input.items[0]!.path });
  assert.deepEqual(requests, plan.requests.map(({ body }) => body));
  assert.deepEqual(Object.keys(requests[1]!.state), ['summary']);
  assert.doesNotMatch(readFileSync(record, 'utf8'), /Slow search responses|eight seconds|issues\/1.md|fixture-key/);
  const offline = replay(record);
  assert.ok('items' in offline);
  assert.deepEqual(offline.items[0]?.judgments, result.items[0]!.judgments);
});

test('structured inputs require explicit fields, authorization, valid IDs, and a consistent shape before any request', async () => {
  const { client, requests } = mock([]);
  const row = input.items[0]!;
  const opts = { fields: ['title'], idField: 'id', allowFields: ['item.title'] };
  const plan = client.previewCheck(question, row, opts);
  assert.equal(plan.status, 'success');
  assert.deepEqual(plan.requests[0]!.body.state, { title: row.title });
  assert.deepEqual(cli(['check', question, '--input', '-', '--fields', 'title', '--id-field', 'id', '--allow-fields', 'item.title'], row), plan);
  const denied = await client.check(question, row, { fields: ['title'] });
  assert.equal(denied.status, 'failed');
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  assert.doesNotMatch(JSON.stringify(denied), /Slow search responses/);
  for (const result of [
    await client.check(question, row, access),
    await client.check(question, [row, row], opts),
    await client.check(question, [row, { id: 'B', title: 12 }], opts),
    await client.check(question, { ...row, token: 'private' }, { fields: ['token'], allowFields: ['item.token'] }),
    await client.check(question, text, { ...access, accept: 0.5, reject: 0.5 }),
    await client.choose('Which?', text, { ...access, options: ['same', 'same'] }),
    await client.score('How?', text, { ...access, levels: ['one'] }),
    await client.classify(text, { ...access, labels: ['bug', 'bug'] }),
    await client.ask({ ...definitions, apiKey: 'forbidden' }, input, opts),
  ]) assert.equal(result.status, 'failed');
  assert.equal(requests.length, 0);
});

test('criteria files and inline criteria agree; files cannot grant permission or expose unrelated fields', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-criteria-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const criteria = join(dir, 'criteria.json');
  const path = join(dir, 'input.txt');
  writeFileSync(path, 'description: a delay\nsecond line\n');
  const file = ['--input', path, '--allow-fields', 'item.text'];
  for (const [command, inline, document] of [
    [['check', question], ['--yes', yes, '--no', no], { true: yes, false: no }],
    [['choose', question], ['--options', 'one,two'], { options: ['one', 'two'] }],
    [['score', question], ['--level', 'one', '--level', 'two'], { levels: ['one', 'two'] }],
    [['classify'], ['--labels', 'bug,review'], { labels: ['bug', 'review'] }],
  ] as const) {
    writeFileSync(criteria, JSON.stringify(document));
    const fromFile = cli([...command, '--criteria', criteria, ...file]);
    assert.deepEqual(fromFile, cli([...command, ...inline, ...file]));
    assert.equal(fromFile.requests[0].body.state.text, readFileSync(path, 'utf8'));
    writeFileSync(criteria, JSON.stringify({ ...document, allowFields: ['item.text'] }));
    const rejected = cli([...command, '--criteria', criteria, '--input', path], text, 2);
    assert.doesNotMatch(JSON.stringify(rejected), /a delay|second line/);
  }
});

test('text arrays remain independent, including rank queries and an explicit zero threshold', async () => {
  const { client, requests } = mock([{ q0: noul(0) }, { q0: noul(0.9) }]);
  const result = await client.rank('query', ['first', 'second'], { allowFields: ['item.text', 'context.query'], threshold: 0 });
  assert.ok('groups' in result);
  assert.deepEqual(result.groups.accepted.map((row) => row.index), [1, 0]);
  assert.deepEqual(requests.map(({ state }) => state), [{ query: 'query', text: 'first' }, { query: 'query', text: 'second' }]);
});

test('invalid JavaScript shortcut options cannot silently change what runs', async () => {
  const { client, requests } = mock([]);
  const extra = { ...access, levels: ['low', 'high'] };
  const wrong = await client.check(question, text, extra);
  assert.equal(wrong.status, 'failed');
  assert.equal(wrong.error.code, 'INVALID_ARGUMENTS');
  const missing = await Reflect.apply(client.choose, client, [question, text]);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error.code, 'INVALID_ARGUMENTS');
  assert.equal(requests.length, 0);
});

test('one-shot SDK functions use the same permission gate and never rely on a global client', async () => {
  const config = { model, apiKey: 'fixture-key', fetch: async () => { throw new Error('unexpected network call'); } };
  const results = await Promise.all([
    check(config, question, text), choose(config, question, text, { options: ['bug', 'feature'] }),
    rate(config, question, text, { levels }), classify(config, text, { labels }), rank(config, 'query', [text]),
    ask(config, definitions, input), run(config, { ...definitions, schema_version: '1', version: '1', name: 'review' }, input),
  ]);
  for (const result of results) {
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'NOT_AUTHORIZED');
  }
});

test('CLI rejects ambiguous, missing and inappropriate options instead of ignoring them', () => {
  for (const args of [
    ['check', question, '--yes', yes], ['check', question, '--threshold', '0.5', '--accept', '0.6', '--reject', '0.3'],
    ['check', question, '--accept', '0.6'], ['check', question, '--threshold', '0.7junk'],
    ['choose', 'Which?'], ['choose', 'Which?', '--options', 'a,b', '--threshold', '0.8'],
    ['score', 'Rate it', '--level', 'one'], ['classify', '--labels', 'bug,bug'],
    ['classify', '--labels', 'bug', '--criteria', 'examples/issue-triage/labels.yaml'],
    ['ask', 'examples/issue-triage/questions.yaml', '--fields', 'title'],
    ['run', 'examples/knowledge-search', '--level', 'bad'],
  ]) assert.equal(cli([...args, ...stdin], text, 2).status, 'failed');
});
