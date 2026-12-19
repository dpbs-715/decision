import { failure, type Failure } from '../core/result.ts';
import type { EvaluationManifest } from '../evidence/format.ts';
import { prepareRecipe } from '../recipes/recipe.ts';
import { unsafeId } from '../security/fields.ts';
import { executeRows } from '../runtime/execute.ts';
import { planInputs, preview } from '../runtime/plan.ts';
import type { ClientConfig, PreviewResult, RunOptions, RunResult, RunStats } from '../runtime/types.ts';
import { compareReports } from './compare.ts';
import { prepareDataset } from './dataset.ts';
import { matchesKind, predict, predictionKind } from './prediction.ts';
import { scoreDocuments, validReport } from './score.ts';
import type { EvaluateOptions, EvaluationReport, EvaluationRunOptions, PredictionReport, ScoreOptions, ScoreReport } from './types.ts';
import { validOptions } from './validation.ts';

type Unfinished = Extract<RunResult, { error: unknown }>;
export type EvaluationRunResult = Unfinished | (PredictionReport & { execution: RunStats });
export type EvaluationResult = Unfinished | (EvaluationReport & { execution: RunStats });

function prepare(config: ClientConfig, recipe: unknown, dataset: unknown, options: EvaluationRunOptions, source: 'inputs-only' | { gold: unknown }) {
  const { prediction, gold: _gold, scoring: _scoring, baseline: _baseline, ...run }: RunOptions & EvaluateOptions = options;
  if ('idField' in run || 'returnFields' in run || 'onItem' in run || 'order' in run) {
    return failure('INVALID_ARGUMENTS', 'Evaluation owns item IDs and requires complete, non-streaming output.');
  }
  const data = prepareDataset(dataset, source);
  if ('error' in data) return data;
  const prepared = prepareRecipe(recipe);
  if (prepared.status === 'failed') return prepared;
  const kind = predictionKind(prepared.recipe, prediction);
  if (typeof kind !== 'string') return kind;
  const manifest: EvaluationManifest = { split: data.split, prediction: kind, cases: [] };
  for (const [index, reference] of data.references.entries()) {
    const { id, input_fingerprint } = reference;
    if (unsafeId(id, Boolean(run.record || run.recordDir))) {
      return failure('INVALID_ID', 'Use opaque case IDs when recording evidence.');
    }
    const count = data.inputs[index]!.items.length;
    if (kind !== 'ranking' && count !== 1) return failure('INVALID_DATASET', 'Scalar predictions require exactly one item per case.');
    if (!matchesKind(kind, reference)) return failure('ANSWER_TYPE_MISMATCH', 'The reference does not match the prediction kind.');
    manifest.cases.push({ id, count, input_fingerprint });
  }
  const plan = planInputs(config, prepared, data.inputs, kind === 'ranking' ? { ...run, idField: 'id' } : run);
  if (plan.status === 'failed') return plan;
  return { plan, manifest, references: structuredClone(data.references) };
}

export function previewEvaluation(config: ClientConfig, recipe: unknown, dataset: unknown, options: EvaluationRunOptions): PreviewResult {
  if (options.record !== undefined || options.recordDir !== undefined) {
    return failure('INVALID_ARGUMENTS', 'A preview cannot record evidence.');
  }
  const task = prepare(config, recipe, dataset, options, 'inputs-only');
  return 'error' in task ? task : preview(task.plan);
}

async function collect({ plan, manifest }: Exclude<ReturnType<typeof prepare>, Failure>): Promise<EvaluationRunResult> {
  const result = await executeRows(plan, manifest);
  if ('error' in result) return result;
  const { execution, rows } = result;
  return { ...predict(manifest, plan, rows, execution.failures, result.status === 'partial'), execution };
}

export async function runEvaluation(config: ClientConfig, recipe: unknown, dataset: unknown, options: EvaluationRunOptions): Promise<EvaluationRunResult> {
  if (!options?.record && !options?.recordDir) return failure('INVALID_ARGUMENTS', 'eval run requires an explicit evidence destination.');
  const task = prepare(config, recipe, dataset, options, 'inputs-only');
  return 'error' in task ? task : collect(task);
}

// Apply gates once, at the stage that has all the evidence needed for relative checks.
export function finishEvaluation(scoreWith: (options: ScoreOptions) => ScoreReport | Failure,
  options: ScoreOptions, baseline?: ScoreReport): EvaluationReport | Failure {
  const { gates, ...definition } = options;
  const score = scoreWith(baseline ? definition : options);
  if (score.status === 'failed') return score;
  const comparison = baseline && compareReports(baseline, score, gates);
  if (comparison?.status === 'failed') return comparison;
  return { kind: 'evaluation', status: 'success', score, ...(comparison && { comparison }), gate: comparison?.gate ?? score.gate };
}

export async function evaluate(config: ClientConfig, recipe: unknown, dataset: unknown,
  options: Omit<EvaluateOptions, 'gold'> & { gold?: unknown }): Promise<EvaluationResult> {
  const { gold, scoring = {}, baseline, ...run } = options;
  if (!validOptions(scoring)) return failure('INVALID_EVALUATION', 'Check cutoffs, relevance threshold and quality gates.');
  if (baseline !== undefined && !validReport(baseline)) return failure('INVALID_REPORT', 'Provide an intact v1 baseline report.');
  const task = prepare(config, recipe, dataset, run, { gold });
  if ('error' in task) return task;
  const snapshot = structuredClone({ scoring, baseline });
  const result = await collect(task);
  if ('error' in result) return result;
  const report = finishEvaluation((settings) => scoreDocuments(result.predictions, task.references, settings, result.split),
    snapshot.scoring, snapshot.baseline);
  if (report.status === 'failed') return { ...report, execution: result.execution };
  return { ...report, status: result.status, execution: result.execution };
}
