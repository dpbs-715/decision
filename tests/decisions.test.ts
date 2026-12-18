import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { simulate, test as testRecipe, type Recipe, type Condition } from '../src/sdk/index.ts';
import guides from '../examples/document-review/items.json' with { type: 'json' };

const sample = (name: string, file: string) => parse(readFileSync(`examples/${name}/${file}.yaml`, 'utf8'));
const review: Recipe = sample('document-review', 'recipe');
const base = {
  schema_version: '1', name: 'rules', version: '1',
  judgments: {
    a: { type: 'probability', question: 'Does A hold?' },
    b: { type: 'probability', question: 'Does B hold?' },
  },
} as const satisfies Recipe;
const bounds = { accept: { gte: 0.7 }, reject: { lte: 0.3 } };
const a = { a: bounds };
const b = { b: bounds };

for (const name of ['document-review', 'issue-triage']) {
  test(`${name}: CLI and SDK run the same declarative cases offline`, () => {
    const result = testRecipe(sample(name, 'recipe'), sample(name, 'tests'));
    assert.ok('passed' in result, JSON.stringify(result));
    assert.equal(result.failed, 0, JSON.stringify(result.cases));
    const out = execFileSync(process.execPath, ['src/cli/index.ts', 'test', `examples/${name}`], { env: {} });
    assert.deepEqual(JSON.parse(out.toString()), result);
  });
}

test('weighted scores use effective weights, keep raw values, and never manufacture a missing score', () => {
  const { judgments, name, version, schema_version } = review;
  const inputs = ['clarity', 'coverage', 'examples', 'style'].map((field, i) => ({
    field, weight: [0.4, 0.3, 0.2, 0.1][i]!,
  }));
  const strict = { op: 'weighted_average', inputs } as const;
  const result = simulate({
    judgments, name, version, schema_version,
    metrics: {
      strict,
      flexible: { ...strict, missing: { policy: 'ignore', min_coverage: 0.9 } },
      normalized: { op: 'average', inputs: [{ field: 'clarity', normalize: 'min_max' }] },
      fraction: { op: 'average', inputs: [{ field: 'clarity', normalize: 'divide_by_max' }] },
    },
    output: { sort: [{ field: 'strict', order: 'asc' }] },
  }, [guides[1]!, guides[0]!, { judgments: { ...guides[0]!.judgments, coverage: null } }]);
  assert.ok('items' in result, JSON.stringify(result));
  assert.equal(result.completeness, 'incomplete');
  assert.deepEqual(result.items.map((row) => row.index), [1, 0, 2]);
  const [whole, enough, short] = result.items;
  assert.equal(whole!.judgments.clarity, 4);
  assert.equal(whole!.metrics!.strict!.value, 4.1);
  assert.equal(whole!.metrics!.normalized!.value, 0.75);
  assert.equal(whole!.metrics!.fraction!.value, 0.8);
  assert.equal(enough!.metrics!.strict!.status, 'unavailable');
  assert.equal(enough!.metrics!.strict!.value, undefined);
  assert.deepEqual(enough!.metrics!.flexible!.missing, ['style']);
  assert.equal(enough!.metrics!.flexible!.coverage, 0.9);
  assert.ok(Math.abs(enough!.metrics!.flexible!.value! - 37 / 9) < 1e-12);
  assert.equal(short!.metrics!.flexible!.status, 'unavailable');
  assert.equal(short!.metrics!.flexible!.value, undefined);
  assert.equal(short!.metrics!.normalized!.value, 0.75);
});

test('a decimal weight sum at exactly 80% meets the minimum, but lower coverage does not', () => {
  const metric = {
    op: 'weighted_average',
    inputs: [{ field: 'a', weight: 0.7 }, { field: 'b', weight: 0.1 }, { field: 'c', weight: 0.2 }],
    missing: { policy: 'ignore', min_coverage: 0.8 },
  } as const;
  const result = simulate({ ...base,
    judgments: { ...base.judgments, c: base.judgments.a },
    metrics: { exact: metric, stricter: { ...metric, missing: { policy: 'ignore', min_coverage: 0.80001 } } },
  }, { judgments: { a: 1, b: 1, c: null } });
  assert.ok('items' in result);
  const metrics = result.items[0]!.metrics!;
  assert.equal(metrics.exact!.value, 1);
  assert.equal(metrics.exact!.coverage, 0.8);
  assert.equal(metrics.stricter!.status, 'unavailable');
});

test('numeric and conditional aggregates treat uncertainty as missing, not negative', () => {
  const inputs = [{ field: 'a' }, { field: 'b' }];
  const conditions = [a, b];
  const result = simulate({ ...base, metrics: {
    lo: { op: 'min', inputs }, hi: { op: 'max', inputs }, total: { op: 'sum', inputs },
    both: { op: 'count', conditions },
    fraction: { op: 'ratio', conditions, missing: { policy: 'ignore', min_coverage: 0.5 } },
  } }, [
    { judgments: { a: 0.5, b: 0.75 } }, { judgments: { a: 0.5, b: 0.6 } },
    { judgments: { a: 0.2, b: 0.9 } },
  ]);
  assert.ok('items' in result);
  const metrics = result.items[0]!.metrics!;
  assert.equal(metrics.lo!.value, 0.5);
  assert.equal(metrics.hi!.value, 0.75);
  assert.equal(metrics.total!.value, 1.25);
  assert.equal(metrics.both!.status, 'unavailable');
  assert.equal(metrics.fraction!.value, 1);
  assert.equal(metrics.fraction!.denominator, 1);
  assert.equal(result.items[1]!.metrics!.fraction!.status, 'unavailable');
  assert.equal(result.items[2]!.metrics!.both!.value, 1);
  assert.equal(result.items[2]!.metrics!.fraction!.value, 0.5);
});

test('a declared judgment name can coincide with a logical operator', () => {
  for (const field of ['all', 'any', 'not', 'accept']) {
    const result = simulate({ ...base,
      judgments: { [field]: base.judgments.a },
      decision: { mode: 'boolean', when: { not: { [field]: bounds } } },
    }, { judgments: { [field]: 0.1 } });
    assert.ok('groups' in result, JSON.stringify(result));
    assert.equal(result.groups.accepted.length, 1);
  }
});

test('nested rules implement all nine pairs of three-valued logic', () => {
  const values = [0.9, 0.5, 0.1];
  const decisions = ['accepted', 'uncertain', 'rejected'];
  const items = values.flatMap((a) => values.map((b) => ({ judgments: { a, b } })));
  function evaluate(when: Condition) {
    const result = simulate({ ...base, decision: { mode: 'boolean', when } }, items);
    assert.ok('groups' in result, JSON.stringify(result));
    return Object.values(result.groups).flat().sort((x, y) => x.index - y.index).map((row) => row.decision);
  }
  assert.deepEqual(evaluate({ all: [a, b] }), items.map((_, i) => decisions[Math.max(i % 3, Math.floor(i / 3))]));
  assert.deepEqual(evaluate({ not: { any: [a, b] } }), items.map((_, i) => decisions[2 - Math.min(i % 3, Math.floor(i / 3))]));
  assert.equal(evaluate({ a: { accept: { between: [0.5, 0.9] } } })[3], 'accepted');
  assert.equal(evaluate({ a: { accept: { gt: 0.5 }, reject: { lte: 0.5 } } })[3], 'rejected');
});

test('single label limits are independent and applied after metric sorting', () => {
  const result = simulate({ ...review, output: {
    sort: [{ field: 'quality', order: 'desc' }], limits: { matched: { publish: 1 }, uncertain: 0 },
  } }, [...guides, { id: 'best', judgments: { ...guides[0]!.judgments, clarity: 5 } }]);
  assert.ok('single' in result, JSON.stringify(result));
  assert.equal(result.total, 4);
  assert.deepEqual(result.single.matched.publish!.map((row) => row.id), ['best']);
  assert.deepEqual(result.single.matched.review!.map((row) => row.id), ['handbook']);
  assert.deepEqual(result.single.uncertain, []);
  const out = execFileSync(process.execPath, ['src/cli/index.ts', 'simulate', 'examples/document-review',
    '--input', 'examples/document-review/items.json'], { env: {} });
  assert.deepEqual(JSON.parse(out.toString()), simulate(review, guides));
});

test('single separates rule state from label and resolves only decisive priorities', () => {
  const decision = { mode: 'single', rules: [
    { label: 'conflict', when: a }, { label: 'merge', when: b },
  ] } as const;
  const items = [[1, 1], [1, 0.5], [0.5, 1], [0, 0], [1, 0]].map(([a, b]) => ({ judgments: { a: a!, b: b! } }));
  const tied = simulate({ ...base, decision }, items);
  assert.ok('single' in tied);
  assert.deepEqual(tied.single.conflict.map((item) => item.index), [0]);
  assert.deepEqual(tied.single.matched.conflict!.map((item) => item.index), [4]);
  assert.deepEqual(tied.single.uncertain.map((item) => item.index), [1, 2]);
  assert.deepEqual(tied.single.no_match.map((item) => item.index), [3]);
  const priority = simulate({ ...base, decision: {
    mode: 'single', default: 'skip', rules: [{ label: 'merge', when: b }, { label: 'review', priority: 1, when: a }],
  } }, items);
  assert.ok('single' in priority);
  assert.deepEqual(priority.single.matched.review!.map((row) => row.index), [0, 1, 4]);
  assert.deepEqual(priority.single.uncertain.map((row) => row.index), [2]);
  assert.deepEqual(priority.single.matched.skip!.map((row) => row.index), [3]);
});

test('uncertainty does not displace a guaranteed outcome with the same label', () => {
  const result = simulate({ ...base, decision: { mode: 'single', rules: [
    { label: 'merge', when: a, priority: 2 }, { label: 'merge', when: b },
  ] } }, { judgments: { a: 0.5, b: 1 } });
  assert.ok('single' in result);
  assert.deepEqual(result.single.matched.merge![0]!.decision, { status: 'matched', label: 'merge' });
});

test('unavailable values are not three-valued decisions and omitted fields never bypass validation', () => {
  const condition = { any: [a, b] };
  const recipe = { ...base, decision: { mode: 'boolean', when: condition } } as const;
  const unavailable = simulate(recipe, { judgments: { a: 1, b: null } });
  assert.equal(unavailable.status, 'failed');
  assert.equal(unavailable.error.code, 'UNAVAILABLE_VALUE');
  const missing = simulate(review, { judgments: { clarity: 4, coverage: 5, examples: 3, audience: 'public', risk: 0.1 } });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.error.code, 'MISSING_JUDGMENT');
});

test('invalid scales, references, weights and decision definitions fail before evaluation', () => {
  const { judgments } = review;
  const numeric = { op: 'average', inputs: [{ field: 'clarity' }] };
  for (const [changes, code] of [
    [{ metrics: { bad: { op: 'weighted_average', inputs: [{ field: 'style', weight: 0 }] } } }, 'INVALID_WEIGHTS'],
    [{ metrics: { bad: { op: 'sum', inputs: [{ field: 'risk' }, { field: 'style' }] } } }, 'INCOMPATIBLE_SCALES'],
    [{ metrics: { good: numeric, bad: { op: 'max', inputs: [{ field: 'good' }] } } }, 'UNKNOWN_JUDGMENT'],
    [{ metrics: { style: numeric } }, 'DUPLICATE_FIELD'],
    [{ judgments: { ...judgments, style: { ...judgments.style, scale: { min: 5, max: 1 } } } }, 'INVALID_SCALE'],
    [{ output: { sort: [{ field: 'audience', order: 'asc' }] } }, 'INVALID_SORT'],
    [{ decision: { mode: 'boolean', when: { audience: { accept: { eq: 'other' } } } } }, 'INVALID_COMPARISON'],
    [{ decision: { mode: 'boolean', when: { all: [] } } }, 'INVALID_RECIPE'],
    [{ decision: { mode: 'boolean', when: { any: [{ risk: bounds }, a] } } }, 'UNKNOWN_JUDGMENT'],
    [{ decision: { mode: 'multiple', rules: [1, 2].map(() => ({ label: 'x', when: { risk: bounds } })) } }, 'DUPLICATE_LABEL'],
  ] as const) {
    const result = simulate(JSON.parse(JSON.stringify({ ...base, judgments, ...changes })), guides);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code, JSON.stringify(changes));
  }
});
