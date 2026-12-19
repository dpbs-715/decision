import { failure, type Failure } from '../core/result.ts';
import { restoreRows, type ReplayOptions } from '../evidence/replay.ts';
import type { Recipe } from '../recipes/recipe.ts';
import { checkCandidates, prepareDataset } from './dataset.ts';
import { predict, predictionKind } from './prediction.ts';
import { scoreDocuments } from './score.ts';
import type { EvaluationDataset, Gold, PredictionReport, ScoreOptions, ScoreReport } from './types.ts';
import { validGold } from './validation.ts';

function restore(path: string, replacement: unknown, options: ReplayOptions) {
  const restored = restoreRows(path, replacement, options, 'evaluation');
  if ('error' in restored) return restored;
  const { evaluation, current, rows, missing, partial, itemIds } = restored;
  if (!evaluation || predictionKind(current.recipe, evaluation.prediction) !== evaluation.prediction) {
    return failure('INCOMPATIBLE_EVIDENCE', 'The recipe cannot produce the recorded prediction kind.');
  }
  const report = predict(evaluation, current, rows, missing, partial);
  return { report, evaluation, itemIds };
}

export function replayEvaluation(path: string, recipe?: Recipe, options: ReplayOptions = {}): PredictionReport | Failure {
  const result = restore(path, recipe, options);
  return 'error' in result ? result : result.report;
}

export interface EvidenceScoreOptions extends ReplayOptions {
  recipe?: Recipe;
  dataset?: EvaluationDataset;
  scoring?: ScoreOptions;
}

export const scoreEvidence: (path: string, gold: readonly Gold[], options?: EvidenceScoreOptions) => ScoreReport | Failure = scoreEvidenceFile;

export function scoreEvidenceFile(path: string, gold: unknown, options: ReplayOptions & {
  recipe?: unknown; dataset?: unknown; scoring?: ScoreOptions;
} = {}): ScoreReport | Failure {
  const result = restore(path, options.recipe, options);
  if ('error' in result) return result;
  const { report, evaluation, itemIds } = result;
  const mismatch = failure('INPUT_MISMATCH', 'The dataset must describe the same split and cases as the evidence.');
  if (options.dataset !== undefined) {
    const data = prepareDataset(options.dataset, { gold, predictions: report.predictions });
    if ('error' in data) return data;
    if (data.split !== report.split || data.references.length !== report.predictions.length) return mismatch;
    return scoreDocuments(report.predictions, data.references, options.scoring, data.split);
  }
  if (!validGold(gold)) return failure('INVALID_GOLD', 'Supply reference answers for the evaluation.');
  const byId = new Map(gold.map((row) => [row.id, row]));
  if (byId.size !== gold.length) return failure('DUPLICATE_ID', 'Duplicate reference ID.');
  const references: Gold[] = [];
  let offset = 0;
  for (const { id, count } of evaluation.cases) {
    const row = byId.get(id) ?? { id };
    if (evaluation.prediction === 'ranking') {
      const candidates = itemIds.slice(offset, offset + count).map((id) => ({ id }));
      if (!checkCandidates(candidates, row)) return failure('INVALID_CANDIDATES', 'A reference names an unknown candidate.');
    }
    offset += count;
    references.push(row);
    byId.delete(id);
  }
  if (byId.size) return failure('UNKNOWN_CASE', 'A reference ID does not exist in this evidence.');
  return scoreDocuments(report.predictions, references, options.scoring, report.split);
}
