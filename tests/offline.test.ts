import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, simulate, test as testRecipe, type Recipe } from '../src/sdk/index.ts';
import notes from '../examples/knowledge-search/items.json' with { type: 'json' };

const example = 'examples/knowledge-search';
const recipe = {
  schema_version: '1', name: 'search', version: '1.0.0',
  judgments: { relevance: { type: 'probability', question: 'Does the note help?' } },
  decision: {
    mode: 'boolean',
    when: { relevance: { accept: { gte: 0.7 }, reject: { lte: 0.3 } } },
  },
  output: {
    sort: [{ field: 'relevance', order: 'desc' }],
    limits: { accepted: 2, uncertain: 2, rejected: 0 },
  },
} as const satisfies Recipe;

function cli(args: string[], exitCode = 0, input = '') {
  const child = spawnSync(process.execPath, ['src/cli/index.ts', ...args], {
    input, encoding: 'utf8', env: {}, timeout: 10000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, exitCode, child.stderr || child.stdout);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

test('CLI YAML and SDK objects return the same simulated results and original indices', () => {
  const expected = new Client().simulate(recipe, notes);
  assert.ok('groups' in expected);
  assert.equal(expected.source, 'simulated');
  assert.equal(expected.total, 3);
  assert.deepEqual(expected.groups.accepted, [{
    id: 'atomic-stock-updates', index: 2, rank: 1, decision: 'accepted', judgments: { relevance: 0.97 },
  }]);
  assert.deepEqual(expected.groups.rejected, []);
  assert.deepEqual(cli(['simulate', example, '--input', `${example}/items.json`]), expected);
});

test('invalid simulation data fails before filtering and uses the same error codes over stdin', () => {
  for (const [items, code] of [
    [[...notes, ...notes], 'DUPLICATE_ID'],
    [[{ judgments: { relevance: -1 } }], 'INVALID_PROBABILITY'],
    [[{ judgments: {} }], 'MISSING_JUDGMENT'],
    [[{ judgments: { relevance: 0.9, extra: 0.2 } }], 'UNKNOWN_JUDGMENT'],
  ] as const) {
    const result = simulate(recipe, items);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code);
    assert.deepEqual(cli(['simulate', example, '--input', '-'], 2, JSON.stringify(items)), result);
  }
});

test('reject invalid definitions even for judgments not used by a decision', () => {
  const { decision, output, ...base } = recipe;
  const raw = simulate(base, notes);
  assert.ok('items' in raw);
  assert.ok(raw.items.every((item) => !('decision' in item) && !('rank' in item)));
  for (const [definition, code] of [
    [{ ...base, schema_version: '2' }, 'INVALID_RECIPE'],
    [{ ...base, command: 'ignored' }, 'INVALID_RECIPE'],
    [{ ...base, judgments: { relevance: { type: 'probability' } } }, 'INVALID_RECIPE'],
    [{ ...base, output }, 'INVALID_RECIPE'],
    [{ ...base, output: { sort: [{ field: 'absent', order: 'asc' }] } }, 'UNKNOWN_JUDGMENT'],
    [{ ...base, decision: { ...decision, when: { unknown: decision.when.relevance } } }, 'UNKNOWN_JUDGMENT'],
    [{ ...base, decision: { ...decision, when: { relevance: { accept: { foo: 0.7 } } } } }, 'INVALID_RECIPE'],
    [{ ...base, decision: { ...decision, when: { relevance: { accept: { gte: 0.5 }, reject: { lte: 0.5 } } } } }, 'INVALID_THRESHOLDS'],
    [{ ...base, judgments: { relevance: { ...base.judgments.relevance, state: { title: 'item.title' } } } }, 'UNKNOWN_INPUT_FIELD'],
    [{ ...base, judgments: { ...base.judgments, missing: base.judgments.relevance } }, 'MISSING_JUDGMENT'],
  ] as const) {
    const result = simulate(JSON.parse(JSON.stringify(definition)), notes);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code);
  }
});

test('rule tests cover item decisions before limits, batch output, and expected errors', () => {
  const result = cli(['test', example]);
  assert.equal(result.passed, 5);
  assert.equal(result.failed, 0);
  const resultWithTolerance = testRecipe(recipe, { cases: [{
    name: 'numeric tolerance', judgments: { relevance: 0.7001 }, tolerance: 0.001,
    expect: { judgments: { relevance: 0.7 }, decision: 'accepted' },
  }] });
  assert.ok('passed' in resultWithTolerance);
  assert.equal(resultWithTolerance.passed, 1);
});

test('an assertion mismatch reports the path, expected and actual values and exits 1', () => {
  const suite = { cases: [{
    name: 'boundary', judgments: { relevance: 0.7 }, expect: { decision: 'uncertain' },
  }] } as const;
  const report = new Client().test(recipe, suite);
  assert.ok('cases' in report);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.cases[0]?.differences, [
    { path: 'decision', expected: 'uncertain', actual: 'accepted' },
  ]);
  assert.deepEqual(cli(['test', example, '--cases', '-'], 1, JSON.stringify(suite)), report);
});

test('reject empty suites, vacuous assertions, and invalid recipes instead of reporting success', () => {
  const single = { name: 'boundary', judgments: { relevance: 0.7 } };
  for (const cases of [[], [{ ...single, expect: {} }], [{ ...single, expect: { error: {} } }]]) {
    const result = testRecipe(recipe, JSON.parse(JSON.stringify({ cases })));
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_TEST_SUITE');
  }
  const result = testRecipe(JSON.parse('{}'), { cases: [{ ...single, expect: { error: { code: 'INVALID_RECIPE' } } }] });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'INVALID_RECIPE');
});

test('JSON recipes, explicit test files and YAML input work without companion resources', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'recipe.json');
  writeFileSync(file, JSON.stringify(recipe));
  writeFileSync(join(dir, 'tests.yaml'), 'not: valid');
  const result = cli(['simulate', dir, '--input', '-'], 0, 'judgments: { relevance: 0.7 }');
  assert.equal(result.groups.accepted[0].index, 0);
  assert.equal(cli(['test', file, '--cases', `${example}/tests.yaml`]).passed, 5);
  writeFileSync(join(dir, 'recipe.yaml'), 'invalid');
  assert.equal(cli(['simulate', dir, '--input', '-'], 2).error.code, 'AMBIGUOUS_FILE');
  writeFileSync(file, '{"name":"private","name":"not-allowed"}');
  const error = cli(['simulate', file, '--input', '-'], 2, JSON.stringify(notes));
  assert.equal(error.error.code, 'INVALID_DOCUMENT');
  assert.ok(!JSON.stringify(error).includes('private'));
});

test('single-file tests require --cases and reject conflicting arguments', () => {
  const file = `${example}/recipe.yaml`;
  const result = cli(['test', file], 2);
  assert.equal(result.error.code, 'INVALID_ARGUMENTS');
  assert.match(result.error.message, /--cases/);
  for (const args of [
    ['simulate', example],
    ['test', example, '--input', '-'],
    ['simulate', example, '--input', '-', '--input', `${example}/items.json`],
  ]) {
    assert.equal(cli(args, 2).error.code, 'INVALID_ARGUMENTS');
  }
});

test('partial matches still enforce batch order, size and rank despite numeric tolerance', () => {
  const report = testRecipe(recipe, { cases: [{
    name: 'wrong rank and size', items: notes, tolerance: 1,
    expect: { groups: { accepted: [{ rank: 2 }], uncertain: [] } },
  }] });
  assert.ok('cases' in report);
  assert.deepEqual(report.cases[0]?.differences, [
    { path: 'groups.accepted[0].rank', expected: 2, actual: 1 },
    { path: 'groups.uncertain.length', expected: 0, actual: 1 },
  ]);
});

test('duplicate keys, aliases, custom tags and multiple documents never reach rule execution', () => {
  for (const text of [
    'judgments: { relevance: 0.8, relevance: 0.01 }',
    'judgments: { relevance: !custom 0.8 }',
    'judgments: &x [*x]',
    'judgments: { relevance: 0.8 }\n---\nextra: true',
  ]) {
    const result = cli(['simulate', example, '--input', '-'], 2, text);
    assert.equal(result.error.code, 'INVALID_DOCUMENT');
  }
});
