import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateProbabilities, type ProbabilityItem } from '../src/core/probabilities.ts';

const notes = [
  { id: 'B', judgments: { relevance: 0.63 } },
  { id: 'C', judgments: { relevance: 0.12 } },
  { id: 'A', judgments: { relevance: 0.97 } },
];
const sort = [{ field: 'relevance', order: 'desc' }] as const;
const single = { field: 'relevance', acceptAtLeast: 0.7 };
const dual = { ...single, rejectAtMost: 0.3 };

function ids(items: readonly ProbabilityItem[]) {
  return items.map(({ id }) => id);
}

test('ranking preserves raw probabilities and input indices without inventing decisions', () => {
  const result = evaluateProbabilities(notes, { sort });
  assert.ok('items' in result);
  assert.deepEqual(result.items, [
    { id: 'A', index: 2, rank: 1, judgments: { relevance: 0.97 } },
    { id: 'B', index: 0, rank: 2, judgments: { relevance: 0.63 } },
    { id: 'C', index: 1, rank: 3, judgments: { relevance: 0.12 } },
  ]);
});

test('changing only the rule moves B from rejected to uncertain without filling accepted', () => {
  const original = structuredClone(notes);
  const first = evaluateProbabilities(notes, { rule: single, sort });
  assert.ok('groups' in first);
  assert.deepEqual(ids(first.groups.accepted), ['A']);
  assert.deepEqual(ids(first.groups.rejected), ['B', 'C']);
  assert.deepEqual(first.groups.uncertain, []);

  const second = evaluateProbabilities(notes, { rule: dual, sort, limits: { accepted: 2 } });
  assert.ok('groups' in second);
  assert.deepEqual(ids(second.groups.accepted), ['A']);
  assert.deepEqual(ids(second.groups.rejected), ['C']);
  assert.deepEqual(second.groups.uncertain, [
    { id: 'B', index: 0, rank: 1, judgments: { relevance: 0.63 }, decision: 'uncertain' },
  ]);
  assert.deepEqual(notes, original);
});

test('both thresholds are inclusive; unsorted groups retain input order and have no rank', () => {
  const items = [0.7, 0.3, 0, 1, 0.3001, 0.6999].map((relevance) => ({ judgments: { relevance } }));
  const result = evaluateProbabilities(items, { rule: dual });
  assert.ok('groups' in result);
  const { accepted, rejected, uncertain } = result.groups;
  assert.deepEqual(accepted.map((item) => item.index), [0, 3]);
  assert.deepEqual(rejected.map((item) => item.index), [1, 2]);
  assert.deepEqual(uncertain.map((item) => item.index), [4, 5]);
  assert.ok(accepted.every((item) => !('rank' in item) && !('id' in item)));
});

test('zero is a valid rejection threshold, not an omitted threshold', () => {
  const result = evaluateProbabilities(notes, { rule: { ...single, rejectAtMost: 0 } });
  assert.ok('groups' in result);
  assert.deepEqual(ids(result.groups.uncertain), ['B', 'C']);
});

test('limits apply after stable multi-field sorting and only affect their own group', () => {
  const items = [
    { id: 'A', judgments: { relevance: 0.8, risk: 0 } },
    { id: 'B', judgments: { relevance: 0.9, risk: 0.2 } },
    { id: 'C', judgments: { relevance: 0.9, risk: 0.1 } },
    { id: 'D', judgments: { relevance: 0.9, risk: 0.1 } },
    { id: 'E', judgments: { relevance: 0.1, risk: 0 } },
  ];
  const result = evaluateProbabilities(items, {
    rule: dual,
    sort: [...sort, { field: 'risk', order: 'asc' }],
    limits: { accepted: 3, rejected: 0 },
  });
  assert.ok('groups' in result);
  assert.deepEqual(ids(result.groups.accepted), ['C', 'D', 'B']);
  assert.deepEqual(result.groups.accepted.map((item) => item.rank), [1, 2, 3]);
  assert.deepEqual(result.groups.rejected, []);
  const unfiltered = evaluateProbabilities(items);
  assert.ok('items' in unfiltered);
  assert.deepEqual(ids(unfiltered.items), ['A', 'B', 'C', 'D', 'E']);
});

test('a missing or invalid judgment fails the whole run, even if a limit would hide it', () => {
  for (const relevance of [NaN, Infinity, -0.01, 1.01]) {
    const result = evaluateProbabilities([...notes, { judgments: { relevance } }], {
      rule: dual,
      limits: { rejected: 0 },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_PROBABILITY');
    assert.ok(!('groups' in result));
  }
  for (const policy of [{ rule: dual }, { sort }]) {
    const result = evaluateProbabilities([...notes, { judgments: { quality: 0.5 } }], policy);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'MISSING_JUDGMENT');
  }
});

test('no judgments is a missing result, not an invalid probability or a rejection', () => {
  const result = evaluateProbabilities([{ judgments: {} }], { rule: dual });
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'MISSING_JUDGMENT');
});

test('invalid policies cannot produce decisions', () => {
  for (const rule of [
    { ...single, rejectAtMost: 0.7 },
    { ...single, rejectAtMost: 0.8 },
    { ...single, rejectAtMost: -0.1 },
    { ...single, acceptAtLeast: NaN },
    { ...single, acceptAtLeast: 1.1 },
  ]) {
    const result = evaluateProbabilities(notes, { rule });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_THRESHOLDS');
  }
  for (const accepted of [-1, 0.5, Infinity]) {
    const result = evaluateProbabilities(notes, { rule: single, limits: { accepted } });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'INVALID_LIMIT');
  }
});

test('provided IDs must be nonblank and unique', () => {
  const blank = evaluateProbabilities([{ id: '  ', judgments: { relevance: 0.9 } }]);
  assert.equal(blank.status, 'failed');
  assert.equal(blank.error.code, 'INVALID_ID');
  const duplicate = evaluateProbabilities([...notes, ...notes], { rule: dual });
  assert.equal(duplicate.status, 'failed');
  assert.equal(duplicate.error.code, 'DUPLICATE_ID');
});
