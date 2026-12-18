import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { Client, type Recipe } from '../src/sdk/index.ts';
import input from '../examples/knowledge-search/input.json' with { type: 'json' };

const recipe: Recipe = parse(readFileSync('examples/knowledge-search/recipe.yaml', 'utf8'));
const model = 'jev-1.16.0';
const options = { idField: 'id', allowFields: ['context.query', 'item.summary', 'item.title'], returnFields: ['path'] };
const top: Recipe = { ...recipe, output: { sort: [{ field: 'relevance', order: 'desc' }], limits: { accepted: 1, uncertain: 0, rejected: 0 } } };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'run.jsonl');
  let calls = 0;
  const client = new Client({ model, apiKey: 'fixture-key', fetch: async () => {
    calls++;
    assert.match(readFileSync(record, 'utf8'), /"type":"header"/);
    return Response.json({ model, usage: { input_tokens: 40, output_tokens: 1 },
      answers: { q0: { type: 'noul', noul: [0.8, 0.12, 0.97][calls - 1] } } });
  } });
  return { client, record, dir, calls: () => calls };
}

test('record before filtering and replay a different policy with no provider or business fields', async (t) => {
  const { client, record, calls, dir } = fixture(t);
  const run = await client.run(top, input, { ...options, record });
  assert.ok('groups' in run, JSON.stringify(run));
  assert.equal(run.groups.accepted.length, 1);
  const text = readFileSync(record, 'utf8');
  assert.doesNotMatch(text, /fixture-key|notes\/|overselling inventory|Atomic stock updates|Decrement stock/);
  const lines = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((row) => row.type), ['header', 'item', 'item', 'item', 'footer']);
  assert.deepEqual(lines.slice(1, -1).map((row) => row.index), [0, 1, 2]);
  const replayed = client.replay(record, recipe);
  assert.ok('groups' in replayed, JSON.stringify(replayed));
  assert.equal(replayed.source, 'replay');
  assert.deepEqual(replayed.groups.accepted.map((row) => row.id), ['stock', 'transactions']);
  assert.ok(!('fields' in replayed.groups.accepted[0]!));
  const changed: Recipe = { ...recipe, decision: { mode: 'boolean', when: { relevance: { accept: { gte: 0.1 } } } } };
  const reranked = new Client().replay(record, { ...changed, output: { sort: [{ field: 'relevance', order: 'asc' }] } });
  assert.ok('groups' in reranked);
  assert.deepEqual(reranked.groups.accepted.map((row) => row.id), ['branches', 'transactions', 'stock']);
  const edited = structuredClone(recipe);
  edited.judgments.relevance!.question = 'A different question?';
  const incompatible = client.replay(record, edited);
  assert.equal(incompatible.status, 'failed');
  assert.equal(incompatible.error.code, 'INCOMPATIBLE_EVIDENCE');
  const cli = execFileSync(process.execPath, ['src/cli/index.ts', 'replay', record, '--recipe', 'examples/knowledge-search'], { env: {} });
  assert.deepEqual(JSON.parse(cli.toString()), replayed);
  assert.equal(calls(), 3);
  assert.deepEqual(readdirSync(dir), ['run.jsonl']);
});

test('exclusive record creation, invalid locations and contradictory settings fail before any paid request', async (t) => {
  const { client, record, dir, calls } = fixture(t);
  writeFileSync(record, 'original');
  for (const opts of [{ record }, { record: join(dir, 'missing', 'new.jsonl') }, { record, recordDir: dir }]) {
    const result = await client.run(recipe, input, { ...options, ...opts });
    assert.equal(result.status, 'failed');
    assert.match(result.error.code, /^(RECORD_FAILED|INVALID_ARGUMENTS)$/);
  }
  assert.equal(readFileSync(record, 'utf8'), 'original');
  assert.equal(calls(), 0);
});

test('do not record absolute file paths passed as business IDs', async (t) => {
  const { client, record, calls, dir } = fixture(t);
  const items = [{ ...input.items[0]!, id: '/private/notes/secret.md' }];
  const result = await client.run(recipe, { ...input, items }, { ...options, record });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_ID');
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(calls(), 0);
});

test('reject truncated, reordered, altered or partial evidence; replay never fills gaps by calling a model', async (t) => {
  const { client, record, calls, dir } = fixture(t);
  assert.equal((await client.run(top, input, { ...options, record })).status, 'success');
  const rows = readFileSync(record, 'utf8').trimEnd().split('\n');
  for (const lines of [rows.slice(0, -1), [rows[0], rows[2], rows[1], ...rows.slice(3)],
    rows.map((line) => line.replace('0.97', '0.11')),
    rows.map((line) => line.replace('"input_tokens":40', '"input_tokens":99')), [...rows, rows.at(-1)]]) {
    writeFileSync(record, lines.join('\n') + '\n');
    const result = client.replay(record);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_EVIDENCE');
  }
  assert.equal(calls(), 3);
  let attempts = 0;
  const failing = new Client({ model, apiKey: 'fixture-key', fetch: async () => {
    attempts++;
    return new Response('secret', { status: 500 });
  } });
  const result = await failing.run(recipe, input, { ...options, recordDir: dir });
  assert.equal(result.status, 'failed');
  const generated = join(dir, readdirSync(dir).find((file) => file !== 'run.jsonl')!);
  assert.equal(failing.replay(generated).status, 'failed');
  assert.doesNotMatch(readFileSync(generated, 'utf8'), /secret|fixture-key/);
  assert.equal(attempts, 1);
});
