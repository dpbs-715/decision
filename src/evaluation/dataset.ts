import { failure, type Failure } from '../core/result.ts';
import { fingerprint } from '../evidence/format.ts';
import type { InputRow, RunInput } from '../runtime/types.ts';
import { scoreDocuments } from './score.ts';
import type { EvaluationDataset, Gold, Prediction, ScoreOptions, ScoreReport } from './types.ts';
import { validDataset, validGold, validPredictions } from './validation.ts';

/** Compute at prediction time, not after scoring. Excludes case names and reference answers. */
export function inputFingerprint({ context = {}, items }: RunInput) {
  return fingerprint({ context, items });
}

function checkCandidates(items: readonly InputRow[], gold: Gold, prediction?: Prediction) {
  const ranked = prediction && 'ranked_ids' in prediction ? prediction : undefined;
  if (!ranked && !('relevant_ids' in gold) && !('relevance' in gold)) return true;
  const ids = new Set(items.map((item) => item.id));
  if (ids.size !== items.length || items.some((item) => typeof item.id !== 'string' || !item.id.trim())) return false;
  const expected = 'relevant_ids' in gold ? gold.relevant_ids : 'relevance' in gold ? Object.keys(gold.relevance) : [];
  return [expected, ranked?.ranked_ids ?? [], ranked?.raw_ranked_ids ?? []].every((list) => list.every((id) => ids.has(id)));
}

export const scoreDataset: (
  dataset: EvaluationDataset, predictions: readonly Prediction[], gold?: readonly Gold[], options?: ScoreOptions,
) => ScoreReport | Failure = scoreDatasetDocuments;

export function scoreDatasetDocuments(dataset: unknown, predictions: unknown, gold: unknown = [], options: ScoreOptions = {}) {
  if (!validDataset(dataset)) return failure('INVALID_DATASET', 'Expected a v1 dataset with a split and nonempty cases.');
  if (!Array.isArray(gold) || (gold.length && !validGold(gold))) return failure('INVALID_GOLD', 'Invalid reference answers.');
  if (!validPredictions(predictions)) return failure('INVALID_PREDICTIONS', 'Invalid prediction records.');
  const references = new Map<string, Gold>(gold.map((row) => [row.id, row]));
  const byId = new Map(predictions.map((row) => [row.id, row]));
  if (references.size !== gold.length) return failure('DUPLICATE_ID', 'Duplicate reference ID.');
  const assembled: Gold[] = [];
  for (const { id, context = {}, items: local, expected } of dataset.cases) {
    const items = local ?? dataset.items;
    if (!items || (local && dataset.items)) return failure('INVALID_DATASET', 'Select exactly one item source for every case.');
    const external = references.get(id);
    if (expected && external) return failure('DUPLICATE_GOLD', 'Use inline or separate reference answers, not both.');
    if (expected && ('id' in expected || 'input_fingerprint' in expected || !validGold([{ id, ...expected }]))) {
      return failure('INVALID_GOLD', 'Invalid inline reference answer.');
    }
    const hash = inputFingerprint({ context, items });
    if (external?.input_fingerprint && external.input_fingerprint !== hash) {
      return failure('INPUT_MISMATCH', 'The reference was written for different inputs.');
    }
    const reference = { ...(external ?? expected), id, input_fingerprint: hash };
    if (!checkCandidates(items, reference, byId.get(id))) {
      return failure('INVALID_CANDIDATES', 'Use unique candidate IDs and refer only to candidates present in the case.');
    }
    assembled.push(reference);
    references.delete(id);
  }
  if (references.size) return failure('UNKNOWN_CASE', 'A reference ID does not exist in this dataset.');
  // The reference fingerprint can disprove a stale prediction. It never supplies a missing prediction fingerprint.
  return scoreDocuments(predictions, assembled, options, dataset.split);
}
