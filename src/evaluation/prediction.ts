import { sortRows } from '../core/output.ts';
import { failure } from '../core/result.ts';
import type { PreparedPolicy, ResultRow } from '../core/types.ts';
import type { EvaluationManifest, PredictionKind } from '../evidence/format.ts';
import type { Recipe } from '../recipes/recipe.ts';
import type { Gold, Prediction, PredictionReport } from './types.ts';

// Only the recipe and explicit caller settings select the output. Gold must never select a projection.
export function predictionKind(recipe: Recipe, requested?: PredictionKind) {
  const mode = recipe.decision?.mode;
  const judgments = Object.values(recipe.judgments);
  const sortable = Boolean(recipe.output?.sort?.length) && (!mode || mode === 'boolean');
  const scalar = mode === 'boolean' ? 'decision' : mode === 'single' ? 'choice' : mode === 'multiple' ? 'labels'
    : judgments.length !== 1 ? undefined : judgments[0]!.type === 'choice' ? 'choice' : 'score';
  const kind = requested === undefined ? (sortable ? 'ranking' : scalar) : requested;
  if (kind && (kind === scalar || (kind === 'ranking' && (!mode || mode === 'boolean')))) return kind;
  return failure('INVALID_PREDICTION', 'Select a compatible prediction kind or a recipe with an unambiguous output.');
}

export function matchesKind(kind: PredictionKind, row: Gold) {
  if ('relevant_ids' in row || 'relevance' in row) return kind === 'ranking';
  return ['decision', 'choice', 'labels', 'score'].every((key) => !(key in row) || key === kind);
}

function project(kind: PredictionKind, rows: ResultRow[], policy: PreparedPolicy, recipe: Recipe) {
  if (kind === 'ranking') {
    const output = policy.project(rows);
    const ranked = 'items' in output ? output.items : 'groups' in output ? output.groups.accepted : undefined;
    if (!ranked) throw new Error('Expected ranked items or boolean groups.');
    const sort = recipe.output?.sort;
    return {
      ranked_ids: ranked.map((row) => row.id!),
      ...(sort?.length && { raw_ranked_ids: sortRows(rows, sort).map((row) => row.id!) }),
    };
  }
  const { decision, judgments } = rows[0]!;
  if (typeof decision === 'string') return { decision };
  if (decision && 'labels' in decision) {
    return { labels: Object.keys(decision.labels).filter((label) => decision.labels[label] === 'accepted') };
  }
  if (decision) {
    if (decision.status === 'matched') return { choice: decision.label };
    return { status: 'failed' as const, error: { code: `DECISION_${decision.status.toUpperCase()}` } };
  }
  const value = Object.values(judgments)[0]!;
  return typeof value === 'string' ? { choice: value } : { score: value };
}

function missingPrediction(code: string) {
  const status: 'timed_out' | 'cancelled' | 'failed' = code === 'REQUEST_TIMEOUT' || code === 'DEADLINE_EXCEEDED' ? 'timed_out'
    : code === 'CANCELLED' ? 'cancelled' : 'failed';
  return { status, error: { code } };
}

export function predict(manifest: EvaluationManifest, prepared: { recipe: Recipe; policy: PreparedPolicy },
  rows: ResultRow[], missing: readonly { index: number; code: string }[], partial: boolean): PredictionReport {
  const indexed = new Map(rows.map((row) => [row.index, row]));
  const errors = new Map(missing.map(({ index, code }) => [index, code]));
  const predictions: Prediction[] = [];
  let offset = 0;
  for (const { id, input_fingerprint, count } of manifest.cases) {
    const group: ResultRow[] = [];
    let error: string | undefined;
    for (const end = offset + count; offset < end; offset++) {
      const row = indexed.get(offset);
      if (row) group.push(row);
      else error ??= errors.get(offset) ?? 'MISSING_ITEM';
    }
    // Never present a shortened candidate set as a complete ranking or a correct rejection.
    const output = error ? missingPrediction(error) : project(manifest.prediction, group, prepared.policy, prepared.recipe);
    if ('error' in output) partial = true;
    predictions.push({ id, input_fingerprint, ...output });
  }
  return { kind: 'predictions', status: partial ? 'partial' : 'success', split: manifest.split, predictions };
}
