import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import * as sdk from '../src/sdk/index.ts';
import type { Recipe } from '../src/sdk/index.ts';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'decision-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function cli(args: string[], file: string, expected = 0) {
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(92)',
    'src/cli/index.ts', ...args, '--export-recipe', file], { env: { HOME: tmpdir() }, encoding: 'utf8' });
  assert.equal(child.status, expected, child.stderr || child.stdout);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

test('all seven commands export standalone definitions offline with no profile, samples, credential or registration', (t) => {
  const dir = temp(t);
  const criteria = join(dir, 'criteria.json');
  writeFileSync(criteria, JSON.stringify({ true: 'Names a duration.', false: 'No duration.' }));
  const examples = [
    ['check', 'Is the delay quantified?', '--criteria', criteria, '--threshold', '0.5'],
    ['choose', 'Area?', '--options', 'server,client'],
    ['score', 'How clear?', '--level', 'unclear', '--level', 'clear'],
    ['classify', '--labels', 'support,docs', '--threshold', '0.8'],
    ['rank', 'private business query', '--fields', 'title,summary', '--accept', '0.8', '--reject', '0.2'],
    ['ask', 'examples/issue-triage/questions.yaml'], ['run', 'examples/knowledge-search'],
  ];
  const exported = examples.map((args, index) => {
    const path = join(dir, `recipe-${index}.${index % 2 ? 'yaml' : 'json'}`);
    assert.equal(cli(args, path).status, 'success');
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /private business|criteria\.json|allowFields|allow_fields|apiKey|profile|\/Users\/|\/var\//);
    assert.ok(!text.includes(dir));
    const recipe: Recipe = index % 2 ? parse(text) : JSON.parse(text);
    const loaded = sdk.loadRecipe(path);
    assert.equal(loaded.status, 'success');
    return recipe;
  });
  const probability = exported[0]!.judgments.probability!;
  assert.equal(probability.type, 'probability');
  assert.deepEqual(probability.criteria, { true: 'Names a duration.', false: 'No duration.' });
  assert.deepEqual(exported[4]!.judgments.relevance!.state, { title: 'item.title', summary: 'item.summary', query: 'context.query' });
  const original = parse(readFileSync('examples/knowledge-search/recipe.yaml', 'utf8'));
  const judgments = [{ judgments: { relevance: 0.9 } }, { judgments: { relevance: 0.5 } }];
  assert.deepEqual(sdk.simulate(exported[6]!, judgments), sdk.simulate(original, judgments));
  const classified = sdk.simulate(exported[3]!, { judgments: { support: 0.9, docs: 0.2 } });
  assert.ok('multiple' in classified);
  assert.equal(classified.multiple.support!.accepted.length, 1);
});

test('SDK export uses the execution definition, keeps queries variable and preserves image declarations', () => {
  const client = new sdk.Client({ model: 'jev-1.16.0' });
  const options = { fields: ['title'], threshold: 0.7 };
  const result = sdk.exportRecipe({ command: 'rank', options });
  assert.equal(result.status, 'success');
  const items = [{ title: 'Something' }];
  const allowFields = ['context.query', 'item.title'];
  assert.deepEqual(client.preview(result.recipe, { context: { query: 'new query' }, items }, { allowFields }),
    client.previewRank('new query', items, { ...options, allowFields }));
  const image = sdk.exportRecipe({ command: 'check', question: 'Is a button visible?', options: { imageFields: ['screen'] } });
  assert.equal(image.status, 'success');
  assert.equal(image.recipe.input!.item!.screen, 'image');
});

test('unsafe definitions and conflicting modes never create a file or overwrite existing data', (t) => {
  const dir = temp(t);
  const path = join(dir, 'test.yaml');
  for (const args of [
    ['check', 'Is /Users/private/screenshot.png open?'], ['check', 'Use C:\\secret\\screen.jpg'],
    ['check', 'data:image/png;base64,private'], ['rank', 'query', '--execute'], ['rank', 'query', '--preview'],
    ['check', 'Question?', '--auth', 'env'], ['check', 'Question?', '--record', path],
    ['check', 'Question?', '--threshold', '1.2'], ['check', 'Question?', '--allow-fields', 'item.text'],
  ]) {
    assert.equal(cli(args, path, 2).status, 'failed');
    assert.equal(existsSync(path), false);
  }
  writeFileSync(path, 'do not overwrite');
  assert.equal(cli(['check', 'A question?'], path, 1).error.code, 'EXPORT_FAILED');
  assert.equal(readFileSync(path, 'utf8'), 'do not overwrite');
});

test('only the host can supply a decision callback; it cannot be exported or recorded as replayable logic', async (t) => {
  const recipe: Recipe = { schema_version: '1', name: 'local', version: '1', input: { item: { text: 'string' } },
    judgments: { signal: { type: 'probability', question: 'Signal?', state: { text: 'item.text' } } } };
  let calls = 0;
  const client = new sdk.Client({ model: 'local', provider: { name: 'fixture', models: ['local'], capabilities: ['probability'],
    async execute() { calls++; return { status: 'success', answers: { q0: { value: 0.8 } } }; } } });
  const input = { items: [{ text: 'local text' }] };
  const options = { allowFields: ['item.text'] };
  const record = join(temp(t), 'unsafe.jsonl');
  let decisions = 0;
  const decide: sdk.CustomDecision = (row) => {
    decisions++;
    assert.doesNotMatch(JSON.stringify(row), /local text/);
    return row.judgments.signal === 0.8 ? 'accepted' : 'rejected';
  };
  const getter = Object.defineProperty({ ...recipe }, 'name', { get() { decisions++; return 'name'; } });
  assert.equal(sdk.exportRecipe(getter).status, 'failed');
  assert.equal((await client.run(getter, input, options)).status, 'failed');
  const questionFile = Object.defineProperty({ judgments: recipe.judgments }, 'input', { get() { decisions++; return recipe.input; } });
  assert.equal(client.previewAsk(questionFile, input, options).status, 'failed');
  assert.equal(decisions, 0);
  const injected = { ...recipe, decide };
  assert.equal(sdk.exportRecipe(injected).status, 'failed');
  assert.equal((await client.run(injected, input, options)).status, 'failed');
  assert.equal((await client.run({ ...recipe, decide: 'load-module' } as Recipe, input, options)).status, 'failed');
  const conflict = await client.runWithDecision({ ...recipe, decision: { mode: 'boolean', when: { signal: { accept: { gte: 0.4 } } } } }, input, decide, options);
  assert.equal(conflict.status, 'failed');
  const blocked = await client.runWithDecision(recipe, input, decide, { ...options, record });
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.error.code, 'UNREPLAYABLE_DECISION');
  assert.equal(existsSync(record), false);
  assert.equal(calls, 0);
  assert.equal(decisions, 0);
  const result = await client.runWithDecision(recipe, input, decide, options);
  assert.ok('groups' in result);
  assert.equal(result.groups.accepted.length, 1);
  assert.equal(calls, 1);
  assert.equal(decisions, 1);
});
