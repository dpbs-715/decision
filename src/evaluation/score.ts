import { isDeepStrictEqual } from 'node:util';
import { failure, type Failure } from '../core/result.ts';
import { fingerprint } from '../evidence/format.ts';
import { isRow } from '../security/fields.ts';
import { assess } from './gates.ts';
import { scoreRanking } from './retrieval.ts';
import type { CaseScore, Gold, Metric, MetricDefinition, Metrics, Prediction, ScoreOptions, ScoreReport } from './types.ts';
import { validCases, validGold, validOptions, validPredictions } from './validation.ts';

function answerFingerprint({ id: _id, input_fingerprint: _input, ...expected }: Gold) {
  if ('labels' in expected) return fingerprint({ labels: expected.labels.toSorted() });
  if ('relevant_ids' in expected) return fingerprint({ relevant_ids: expected.relevant_ids.toSorted() });
  if ('relevance' in expected) return fingerprint({ relevance: expected.relevance, complete: expected.complete ?? false });
  return Object.keys(expected).length ? fingerprint(expected) : null;
}

function scoreCase(gold: Gold, prediction: Prediction | undefined, definition: MetricDefinition): CaseScore | Failure {
  if (gold.input_fingerprint && prediction?.input_fingerprint && gold.input_fingerprint !== prediction.input_fingerprint) {
    return failure('INPUT_MISMATCH', 'The prediction and reference describe different inputs.');
  }
  const value = prediction && !('error' in prediction) ? prediction : undefined;
  const row: CaseScore = {
    id: gold.id, kind: 'unlabeled', status: prediction ? prediction.status ?? 'success' : 'missing',
    ...(prediction && 'error' in prediction && { error_code: prediction.error.code }),
    empty: Boolean(value && 'ranked_ids' in value && !value.ranked_ids.length),
    input_fingerprint: prediction?.input_fingerprint ?? null, expected_fingerprint: answerFingerprint(gold),
    scores: { execution_coverage: Number(Boolean(value)) }, blocked_by: {},
  };
  const mismatch = () => failure('ANSWER_TYPE_MISMATCH', 'Prediction and reference types must match for each case.');
  const { scores } = row;
  if ('relevance' in gold || 'relevant_ids' in gold) {
    if (value && !('ranked_ids' in value)) return mismatch();
    scoreRanking(row, gold, value, definition);
  } else if ('decision' in gold) {
    if (value && !('decision' in value)) return mismatch();
    row.kind = 'decision';
    scores.accuracy = value ? Number(value.decision === gold.decision) : null;
    if (gold.decision !== 'uncertain') {
      const answered = value && value.decision !== 'uncertain';
      scores.answer_coverage = value ? Number(answered) : null;
      scores.answered_accuracy = answered ? scores.accuracy : null;
    }
  } else if ('choice' in gold) {
    if (value && !('choice' in value)) return mismatch();
    row.kind = 'choice';
    scores.accuracy = value ? Number(value.choice === gold.choice) : null;
  } else if ('labels' in gold) {
    if (value && !('labels' in value)) return mismatch();
    row.kind = 'labels';
    scores.accuracy = value ? Number(isDeepStrictEqual(value.labels.toSorted(), gold.labels.toSorted())) : null;
  } else if ('score' in gold) {
    if (value && !('score' in value)) return mismatch();
    const [min, max] = typeof gold.score === 'number' ? [gold.score, gold.score] : gold.score;
    if (min > max) return failure('INVALID_GOLD', 'Score ranges must be increasing.');
    row.kind = 'score';
    scores.accuracy = value ? Number(value.score >= min && value.score <= max) : null;
  }
  return row;
}

function summarize(cases: CaseScore[]) {
  const counts = { success: 0, missing: 0, failed: 0, timed_out: 0, cancelled: 0, empty: 0, no_match: 0, unlabeled: 0 };
  const accumulators = new Map<string, Metric>();
  let unverified = 0;
  for (const row of cases) {
    counts[row.status]++;
    if (row.empty) counts.empty++;
    if (row.kind === 'no_match' || row.kind === 'unlabeled') counts[row.kind]++;
    if (!row.input_fingerprint) unverified++;
    for (const [name, value] of Object.entries(row.scores)) {
      const metric = accumulators.get(name) ?? { numerator: 0, denominator: 0, value: null, eligible: 0, unknown: 0, coverage: null };
      metric.eligible++;
      if (value === null) metric.unknown++;
      else {
        metric.numerator += value;
        metric.denominator++;
      }
      accumulators.set(name, metric);
    }
  }
  const metrics: Metrics = Object.fromEntries(accumulators);
  for (const metric of Object.values(metrics)) {
    metric.value = metric.denominator ? metric.numerator / metric.denominator : null;
    metric.coverage = metric.denominator / metric.eligible;
  }
  return { counts, unverified, metrics };
}

export const scorePredictions: (
  predictions: readonly Prediction[], gold: readonly Gold[], options?: ScoreOptions,
) => ScoreReport | Failure = scoreDocuments;

export function scoreDocuments(predictions: unknown, gold: unknown, options: ScoreOptions = {},
  split: ScoreReport['split'] = 'unspecified'): ScoreReport | Failure {
  if (!validOptions(options)) return failure('INVALID_EVALUATION', 'Check cutoffs, relevance threshold and quality gates.');
  if (!validGold(gold)) return failure('INVALID_GOLD', 'Supply nonempty references with at most one answer type per ID.');
  if (!validPredictions(predictions)) return failure('INVALID_PREDICTIONS', 'Supply one valid prediction or failure per ID.');
  const byId = new Map(predictions.map((row) => [row.id, row]));
  if (byId.size !== predictions.length || new Set(gold.map((row) => row.id)).size !== gold.length) {
    return failure('DUPLICATE_ID', 'Case IDs must be unique in each file.');
  }
  const definition: MetricDefinition = {
    k: (options.k ?? [1, 3]).toSorted((a, b) => a - b), relevance_threshold: options.relevance_threshold ?? 1,
  };
  const cases: CaseScore[] = [];
  const includeRaw = predictions.some((row) => 'raw_ranked_ids' in row);
  for (const expected of gold) {
    const row = scoreCase(expected, byId.get(expected.id), definition);
    if ('error' in row) return row;
    if (includeRaw && row.kind === 'retrieval') {
      for (const limit of definition.k) row.scores[`raw_hit@${limit}`] ??= null;
    }
    cases.push(row);
    byId.delete(expected.id);
  }
  if (byId.size) return failure('UNKNOWN_CASE', 'A prediction has no corresponding case in the reference set.');
  cases.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const summary = summarize(cases);
  const data = { status: 'success', kind: 'score', schema_version: '1', split, total: cases.length, definition, cases,
    ...summary, gate: assess(options.gates, summary.metrics) } as const;
  return { ...data, fingerprint: fingerprint(data) };
}

// A report checksum detects accidental edits; it is not proof of authorship.
export function validReport(value: unknown): value is ScoreReport {
  if (!isRow(value) || value.status !== 'success' || value.kind !== 'score' || value.schema_version !== '1' ||
      (value.split !== 'development' && value.split !== 'holdout' && value.split !== 'unspecified') ||
      !validOptions(value.definition) || !value.definition.k || value.definition.relevance_threshold === undefined ||
      !validCases(value.cases) || value.cases.length !== value.total || new Set(value.cases.map((row) => row.id)).size !== value.total) return false;
  const { fingerprint: digest, ...payload } = value;
  if (fingerprint(payload) !== digest) return false;
  const summary = summarize(value.cases);
  return isDeepStrictEqual(value.metrics, summary.metrics) && isDeepStrictEqual(value.counts, summary.counts) && value.unverified === summary.unverified;
}
