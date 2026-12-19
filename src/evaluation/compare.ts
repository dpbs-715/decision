import { failure, type Failure } from '../core/result.ts';
import { assess } from './gates.ts';
import { validReport } from './score.ts';
import type { CaseScore, ComparisonReport, Gates, MetricDiff, ScoreReport } from './types.ts';
import { validOptions } from './validation.ts';

function exclusion(before: CaseScore, after: CaseScore | undefined) {
  if (!after) return 'removed';
  if (!before.input_fingerprint || !after.input_fingerprint) return 'unverified_input';
  if (before.input_fingerprint !== after.input_fingerprint) return 'changed_input';
  if (before.expected_fingerprint !== after.expected_fingerprint) return 'changed_gold';
  if (!before.expected_fingerprint) return 'unlabeled';
}

function compareMetric(name: string, baseline: ScoreReport, current: ScoreReport, byId: ReadonlyMap<string, CaseScore>) {
  const diff: MetricDiff = { paired: 0, baseline: null, current: null, delta: null,
    improved: [], regressed: [], unchanged: [], excluded: [] };
  const sameDefinition = baseline.definition.relevance_threshold === current.definition.relevance_threshold ||
    !/^(?:hit@|raw_hit@|precision@|recall@|ndcg@|mrr$|no_match_accuracy$)/.test(name);
  let oldSum = 0;
  let newSum = 0;
  for (const before of baseline.cases) {
    const after = byId.get(before.id);
    const previous = before.scores[name];
    const next = after?.scores[name];
    const reason = baseline.split === current.split ? exclusion(before, after) : 'changed_split';
    if (reason) {
      diff.excluded.push({ id: before.id, reason });
      continue;
    }
    if (previous === undefined && next === undefined) continue;
    if (!sameDefinition || previous == null || next == null) {
      diff.excluded.push({ id: before.id, reason: !sameDefinition ? 'changed_definition' : 'unscored' });
      continue;
    }
    diff.paired++;
    oldSum += previous;
    newSum += next;
    if (next > previous) diff.improved.push(before.id);
    else if (next < previous) diff.regressed.push(before.id);
    else diff.unchanged.push(before.id);
  }
  if (diff.paired) {
    diff.baseline = oldSum / diff.paired;
    diff.current = newSum / diff.paired;
    diff.delta = (newSum - oldSum) / diff.paired;
  }
  return diff;
}

export const compareReports: (
  baseline: ScoreReport, current: ScoreReport, gates?: Gates,
) => ComparisonReport | Failure = compareDocuments;

export function compareDocuments(baseline: unknown, current: unknown, gates?: Gates): ComparisonReport | Failure {
  if (!validOptions({ gates })) return failure('INVALID_EVALUATION', 'Invalid comparison gates.');
  if (!validReport(baseline) || !validReport(current)) return failure('INVALID_REPORT', 'Provide two intact v1 score reports.');
  const original = new Set(baseline.cases.map((row) => row.id));
  const byId = new Map(current.cases.map((row) => [row.id, row]));
  const names = new Set([...Object.keys(baseline.metrics), ...Object.keys(current.metrics)]);
  const metrics = Object.fromEntries([...names].map((name) => [name, compareMetric(name, baseline, current, byId)]));
  return {
    status: 'success', kind: 'comparison', schema_version: '1', baseline: baseline.metrics, current: current.metrics,
    added: [...byId.keys()].filter((id) => !original.has(id)), removed: [...original].filter((id) => !byId.has(id)),
    metrics, gate: assess(gates, current.metrics, metrics),
  };
}
