import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareReports, inputFingerprint, scoreDataset, scorePredictions, type Gold, type Prediction, type ScoreReport } from '../src/sdk/index.ts';

const original = 'a'.repeat(64);
const changed = 'b'.repeat(64);
const answer = (id: string, decision: 'accepted' | 'rejected' | 'uncertain'): Prediction =>
  ({ id, decision, input_fingerprint: original });
const expected = (id: string): Gold => ({ id, decision: 'accepted' });

function report(predictions: Prediction[], gold: Gold[]): ScoreReport {
  const result = scorePredictions(predictions, gold);
  assert.equal(result.status, 'success', JSON.stringify(result));
  return result;
}

test('overall accuracy, accuracy on definite answers and answer coverage have different denominators', () => {
  const ids = Array.from({ length: 100 }, (_, i) => `q-${i}`);
  const predictions = ids.map((id, i) => answer(id, i < 72 ? 'accepted' : i < 80 ? 'rejected' : 'uncertain'));
  const result = report(predictions, ids.map(expected));
  assert.equal(result.metrics.accuracy!.value, 0.72);
  assert.equal(result.metrics.answered_accuracy!.value, 0.9);
  assert.equal(result.metrics.answered_accuracy!.denominator, 80);
  assert.equal(result.metrics.answer_coverage!.value, 0.8);
  assert.equal(result.metrics.execution_coverage!.value, 1);
  assert.equal(result.gate.status, 'not_configured');
  const abstained = report([answer('a', 'uncertain'), answer('b', 'uncertain')], [expected('a'), { id: 'b', decision: 'uncertain' }]);
  assert.equal(abstained.metrics.accuracy!.value, 0.5);
  assert.equal(abstained.metrics.answered_accuracy!.value, null);
  assert.equal(abstained.metrics.answered_accuracy!.denominator, 0);
  assert.equal(abstained.metrics.answer_coverage!.value, 0);
});

test('partial relevance: an unknown first candidate blocks Hit@1 but not a proven Hit@3', () => {
  const result = report([{ id: 'q', ranked_ids: ['unknown', 'yes', 'no'], raw_ranked_ids: ['yes'] }],
    [{ id: 'q', relevance: { yes: 2, no: 0 } }]);
  const row = result.cases[0]!;
  assert.equal(row.scores['hit@1'], null);
  assert.deepEqual(row.blocked_by['hit@1'], ['unknown']);
  assert.equal(row.scores['hit@3'], 1);
  assert.equal(row.scores['raw_hit@1'], 1);
  assert.equal(row.scores['precision@3'], null);
  assert.equal(row.scores['recall@3'], null);
  assert.equal(row.scores.mrr, null);
  assert.equal(result.metrics['hit@1']!.denominator, 0);
  assert.equal(result.metrics['hit@1']!.unknown, 1);
  assert.equal(result.metrics['hit@3']!.denominator, 1);
  assert.equal(result.unverified, 1);
  const negative = report([{ id: 'q', ranked_ids: ['no'] }], [{ id: 'q', relevance: { yes: 1, no: 0 } }]);
  assert.equal(negative.metrics['hit@1']!.value, 0);
  assert.equal(negative.metrics.mrr!.value, 0);
});

test('separate no-match, empty results, missing predictions, failed execution, and unlabeled cases', () => {
  const result = report([
    { id: 'none', ranked_ids: [] }, { id: 'miss', ranked_ids: [] }, { id: 'false-positive', ranked_ids: ['irrelevant'] },
    { id: 'offline', status: 'failed', error: { code: 'UNAVAILABLE' } }, { id: 'unknown', ranked_ids: [] },
  ], [
    { id: 'none', relevant_ids: [] }, { id: 'miss', relevant_ids: ['a'] }, { id: 'false-positive', relevant_ids: [] },
    { id: 'absent', relevant_ids: [] }, { id: 'offline', relevant_ids: [] }, { id: 'unknown' },
  ]);
  assert.equal(result.counts.no_match, 4);
  assert.equal(result.counts.empty, 3);
  assert.equal(result.counts.missing, 1);
  assert.equal(result.counts.failed, 1);
  assert.equal(result.counts.unlabeled, 1);
  assert.equal(result.metrics.no_match_accuracy!.value, 0.5);
  assert.equal(result.metrics.no_match_accuracy!.denominator, 2);
  assert.equal(result.metrics['hit@1']!.value, 0);
  assert.equal(result.metrics.execution_coverage!.value, 4 / 6);
  assert.equal(result.cases.find((row) => row.id === 'offline')!.error_code, 'UNAVAILABLE');
  assert.equal(result.cases.find((row) => row.id === 'absent')!.status, 'missing');
});

test('rank metrics use fixed K, and label sets, choices and inclusive score ranges are deterministic', () => {
  const predictions: Prediction[] = [
    { id: 'r', ranked_ids: ['wrong', 'right'] }, { id: 'labels', labels: ['backend', 'perf'] },
    { id: 'choice', choice: 'server' }, { id: 'score', score: 3.5 },
  ];
  const gold: Gold[] = [
    { id: 'r', relevant_ids: ['right', 'another'] }, { id: 'labels', labels: ['perf', 'backend'] },
    { id: 'choice', choice: 'server' }, { id: 'score', score: [3.5, 4] },
  ];
  const result = report(predictions, gold);
  assert.equal(result.metrics.mrr!.value, 0.5);
  assert.equal(result.metrics['precision@3']!.value, 1 / 3);
  assert.equal(result.metrics['recall@3']!.value, 0.5);
  assert.equal(result.metrics.accuracy!.value, 1);
  assert.deepEqual(result, report(predictions.toReversed(), gold.toReversed()));
  assert.deepEqual(predictions[1], { id: 'labels', labels: ['backend', 'perf'] });
  assert.doesNotMatch(JSON.stringify(result), /backend|server|another|"right"/);
});

test('invalid identities, shapes, conflicting input fingerprints, and unknown metrics fail closed', () => {
  for (const [predictions, gold, options] of [
    [[], [], {}], [[answer('a', 'accepted'), answer('a', 'accepted')], [expected('a')], {}],
    [[], [expected('a'), expected('a')], {}], [[answer('a', 'accepted')], [expected('b')], {}],
    [[answer('a', 'accepted')], [{ ...expected('a'), input_fingerprint: changed }], {}],
    [[{ id: 'a', ranked_ids: ['x', 'x'] }], [{ id: 'a', relevant_ids: ['x'] }], {}],
    [[{ id: 'a', score: 4 }], [{ id: 'a', score: [4, 3] }], {}],
    [[{ id: 'a', ranked_ids: [] }], [expected('a')], {}],
    [[{ id: 'a', decision: 'accepted', expected: 'private' }], [expected('a')], {}],
    [[answer('a', 'accepted')], [expected('a')], { k: [0] }],
    [[answer('a', 'accepted')], [expected('a')], { gates: { minimum: { unknown: 0 } } }],
  ] as const) {
    const result = scorePredictions(JSON.parse(JSON.stringify(predictions)), JSON.parse(JSON.stringify(gold)), options);
    assert.equal(result.status, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test('compare pairs by stable ID, reports regressions despite equal averages and separates appended cases', () => {
  const baseline = report([answer('a', 'accepted'), answer('b', 'rejected'), answer('c', 'accepted')], ['a','b','c'].map(expected));
  const current = report([answer('c', 'accepted'), answer('b', 'accepted'), answer('a', 'rejected'), answer('d', 'accepted')],
    ['d','b','a','c'].map(expected));
  const comparison = compareReports(baseline, current, { max_regressions: { accuracy: 0 }, max_drop: { accuracy: 0 } });
  assert.equal(comparison.status, 'success');
  assert.deepEqual(comparison.added, ['d']);
  assert.deepEqual(comparison.metrics.accuracy!.improved, ['b']);
  assert.deepEqual(comparison.metrics.accuracy!.regressed, ['a']);
  assert.deepEqual(comparison.metrics.accuracy!.unchanged, ['c']);
  assert.equal(comparison.metrics.accuracy!.delta, 0);
  assert.equal(comparison.metrics.accuracy!.paired, 3);
  assert.equal(comparison.gate.status, 'failed');
  const append = compareReports(baseline, current, { minimum: { accuracy: 0.75 }, max_drop: { accuracy: 0 } });
  assert.equal(append.status, 'success');
  assert.equal(append.gate.status, 'passed');
  assert.equal(append.current.accuracy!.value, 0.75);
  assert.equal(append.baseline.accuracy!.value, 2 / 3);
});

test('deletion, unknown or changed inputs, changed gold and missing outcomes block relative acceptance', () => {
  const gold = ['a', 'b'].map(expected);
  const first = answer('a', 'accepted');
  const second = answer('b', 'accepted');
  const baseline = report([first, second], gold);
  for (const current of [
    report([first], [gold[0]!]), report([first, { ...second, input_fingerprint: changed }], gold),
    report([first, { id: 'b', decision: 'accepted' }], gold),
    report([first, second], [gold[0]!, { id: 'b', decision: 'rejected' }]),
    report([first], gold), report([first, { id: 'b', status: 'failed', error: { code: 'FAILED' } }], gold),
  ]) {
    const result = compareReports(baseline, current, { max_drop: { accuracy: 0 } });
    assert.equal(result.status, 'success');
    assert.equal(result.gate.status, 'inconclusive');
    assert.equal(result.metrics.accuracy!.paired, 1);
    assert.deepEqual(result.metrics.accuracy!.unchanged, ['a']);
  }
});

test('dataset identity covers shared candidate order and context, never the expected answer or display name', () => {
  const items = [{ id: 'one', title: 'Private candidate' }, { id: 'two', title: 'Another candidate' }];
  const context = { query: 'Private query' };
  const signature = inputFingerprint({ context, items });
  const predictions = [{ id: 'a', ranked_ids: ['one'], input_fingerprint: signature }];
  const dataset = { schema_version: '1', split: 'development', items, cases: [
    { id: 'a', name: 'Private name', context, expected: { relevant_ids: ['one'] } },
    { id: 'b', context },
  ] } as const;
  const gold = [{ id: 'b', relevant_ids: [] }];
  const result = scoreDataset(dataset, predictions, gold);
  assert.equal(result.status, 'success');
  assert.equal(result.counts.missing, 1);
  assert.equal(result.cases[0]!.input_fingerprint, signature);
  assert.doesNotMatch(JSON.stringify(result), /Private|Another candidate/);
  const duplicated = scoreDataset(dataset, predictions, [{ id: 'a', relevant_ids: ['one'] }]);
  assert.equal(duplicated.status, 'failed');
  assert.equal(duplicated.error.code, 'DUPLICATE_GOLD');
  const stale = scoreDataset({ ...dataset, items: items.toReversed() }, predictions);
  assert.equal(stale.status, 'failed');
  assert.equal(stale.error.code, 'INPUT_MISMATCH');
  const unverified = scoreDataset(dataset, [{ id: 'a', ranked_ids: [] }]);
  assert.equal(unverified.status, 'success');
  assert.equal(unverified.cases[0]!.input_fingerprint, null);
  const altered = { ...dataset, items: [...items, { id: 'three' }] };
  const changedReport = scoreDataset(altered, [{ ...predictions[0]!, input_fingerprint: inputFingerprint({ context, items: altered.items }) }], gold);
  assert.equal(changedReport.status, 'success');
  const diff = compareReports(result, changedReport, { max_drop: { 'hit@1': 0 } });
  assert.equal(diff.status, 'success');
  assert.equal(diff.gate.status, 'inconclusive');
  assert.equal(diff.metrics['hit@1']!.excluded[0]?.reason, 'changed_input');
});

test('holdout and development reports cannot be paired and invalid candidate associations fail validation', () => {
  const items = [{ id: 'a' }];
  const input = { context: {}, items };
  const dataset = { schema_version: '1', split: 'development', cases: [{ id: 'q', ...input }] } as const;
  const predictions = [{ id: 'q', ranked_ids: ['a'], input_fingerprint: inputFingerprint(input) }];
  const gold = [{ id: 'q', relevant_ids: ['a'] }];
  const dev = scoreDataset(dataset, predictions, gold);
  const held = scoreDataset({ ...dataset, split: 'holdout' }, predictions, gold);
  assert.equal(dev.status, 'success');
  assert.equal(held.status, 'success');
  const diff = compareReports(dev, held, { max_drop: { 'hit@1': 1 } });
  assert.equal(diff.status, 'success');
  assert.equal(diff.gate.status, 'inconclusive');
  assert.equal(diff.metrics['hit@1']!.paired, 0);
  assert.equal(scoreDataset(dataset, [{ id: 'q', ranked_ids: ['absent'] }], gold).status, 'failed');
  assert.equal(scoreDataset(dataset, predictions, [{ id: 'q', relevant_ids: ['absent'] }]).status, 'failed');
  assert.equal(scoreDataset(dataset, predictions, [{ id: 'other', relevant_ids: [] }]).status, 'failed');
  assert.equal(scoreDataset({ ...dataset, items }, predictions, gold).status, 'failed');
});

test('equivalent grade maps and label sets keep their identity when reordered or defaults are explicit', () => {
  const predictions = [
    { id: 'rank', input_fingerprint: original, ranked_ids: ['x'] },
    { id: 'tags', input_fingerprint: original, labels: ['a', 'b'] },
  ];
  const before = report(predictions, [{ id: 'rank', relevance: { x: 2, y: 0 } }, { id: 'tags', labels: ['a', 'b'] }]);
  const after = report(predictions, [{ id: 'tags', labels: ['b', 'a'] }, { id: 'rank', relevance: { y: 0, x: 2 }, complete: false }]);
  assert.deepEqual(before, after);
  const comparison = compareReports(before, after, { max_drop: { 'hit@1': 0 } });
  assert.equal(comparison.status, 'success');
  assert.equal(comparison.gate.status, 'passed');
});

test('partial grades with no positive annotation do not establish that the question is answerable', () => {
  const result = report([{ id: 'a', ranked_ids: [] }], [{ id: 'a', relevance: { unrelated: 0 } }]);
  assert.equal(result.counts.no_match, 0);
  assert.equal(result.metrics['hit@1']!.value, null);
  assert.equal(result.metrics.mrr!.value, null);
});

test('unknowns cannot silently improve a gate, except for an explicit coverage allowance', () => {
  const predictions = [{ id: 'a', ranked_ids: ['known'] }, { id: 'b', ranked_ids: ['unlabeled'] }];
  const gold = predictions.map(({ id }) => ({ id, relevance: { known: 1 } }));
  const minimum = { 'hit@1': 1 };
  const strict = scorePredictions(predictions, gold, { gates: { minimum } });
  assert.equal(strict.status, 'success');
  assert.equal(strict.metrics['hit@1']!.coverage, 0.5);
  assert.equal(strict.gate.status, 'inconclusive');
  const relaxed = scorePredictions(predictions, gold, { gates: { minimum, min_coverage: { 'hit@1': 0.5 } } });
  assert.equal(relaxed.status, 'success');
  assert.equal(relaxed.gate.status, 'passed');
  const failed = scorePredictions(predictions, gold, { gates: { minimum, min_coverage: { 'hit@1': 0.9 } } });
  assert.equal(failed.status, 'success');
  assert.equal(failed.gate.status, 'failed');
});

test('raw rankings do not inflate coverage by excluding cases without a raw prediction', () => {
  const result = report([{ id: 'a', ranked_ids: ['x'], raw_ranked_ids: ['x'] }, { id: 'b', ranked_ids: ['x'] }],
    [{ id: 'a', relevant_ids: ['x'] }, { id: 'b', relevant_ids: ['x'] }]);
  assert.equal(result.metrics['raw_hit@1']!.coverage, 0.5);
  assert.equal(result.metrics['hit@1']!.coverage, 1);
});

test('gates cannot pass on empty denominators, mismatched metrics or edited score reports', () => {
  const first = scorePredictions([answer('a', 'uncertain')], [expected('a')], { gates: { minimum: { answered_accuracy: 0 } } });
  assert.equal(first.status, 'success');
  assert.equal(first.gate.status, 'inconclusive');
  const prediction = { id: 'q', input_fingerprint: original, ranked_ids: ['note'] };
  const gold = [{ id: 'q', relevance: { note: 1 } }];
  const a = scorePredictions([prediction], gold, { relevance_threshold: 1 });
  const b = scorePredictions([prediction], gold, { relevance_threshold: 2 });
  assert.equal(a.status, 'success');
  assert.equal(b.status, 'success');
  const different = compareReports(a, b, { max_drop: { 'hit@1': 0 } });
  assert.equal(different.status, 'success');
  assert.equal(different.gate.status, 'inconclusive');
  assert.equal(different.metrics['hit@1']!.delta, null);
  const altered = structuredClone(a);
  altered.metrics['hit@1']!.value = 0.4;
  assert.equal(compareReports(altered, a).status, 'failed');
});
