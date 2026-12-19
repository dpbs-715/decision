import { failure, type Failure } from '../core/result.ts';
import { fingerprint } from '../evidence/format.ts';
import type { InputRow, RunInput } from '../runtime/types.ts';
import { isRow } from '../security/fields.ts';
import { scoreDocuments } from './score.ts';
import type { EvaluationDataset, Gold, Prediction, ScoreOptions, ScoreReport } from './types.ts';
import { validDataset, validGold, validPredictions } from './validation.ts';

function identityFields(row: InputRow) {
  return Object.fromEntries(Object.entries(row).map(([field, value]) => {
    if (isRow(value) && value.type === 'image' && value.source === 'bytes' &&
        (value.data instanceof Uint8Array || value.data instanceof ArrayBuffer)) {
      const data = Buffer.from(new Uint8Array(value.data)).toString('base64');
      return [field, { type: 'image', source: 'base64', data }];
    }
    return [field, value];
  }));
}

/** Compute at prediction time, not after scoring. Excludes case names and reference answers. */
export function inputFingerprint({ context = {}, items }: RunInput) {
  return fingerprint({ context: identityFields(context), items: items.map(identityFields) });
}

export function checkCandidates(items: readonly InputRow[], gold: Gold, prediction?: Prediction) {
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
  if (!validPredictions(predictions)) return failure('INVALID_PREDICTIONS', 'Invalid prediction records.');
  const prepared = prepareDataset(dataset, { gold, predictions });
  if ('error' in prepared) return prepared;
  // The reference fingerprint can disprove a stale prediction. It never supplies a missing prediction fingerprint.
  return scoreDocuments(predictions, prepared.references, options, prepared.split);
}

type ReferenceSource = 'inputs-only' | { gold?: unknown; predictions?: readonly Prediction[] };

export function prepareDataset(dataset: unknown, source: ReferenceSource) {
  const { gold = [], predictions = [] } = source === 'inputs-only' ? {} : source;
  if (!validDataset(dataset)) return failure('INVALID_DATASET', 'Expected a v1 dataset with a split and nonempty cases.');
  if (!Array.isArray(gold) || (gold.length && !validGold(gold))) return failure('INVALID_GOLD', 'Invalid reference answers.');
  if (new Set(dataset.cases.map(({ id }) => id)).size !== dataset.cases.length) {
    return failure('DUPLICATE_ID', 'Case IDs must be unique.');
  }
  const references = new Map<string, Gold>(gold.map((row) => [row.id, row]));
  const byId = new Map(predictions.map((row) => [row.id, row]));
  if (references.size !== gold.length) return failure('DUPLICATE_ID', 'Duplicate reference ID.');
  const inputs: RunInput[] = [];
  const assembled: (Gold & { input_fingerprint: string })[] = [];
  for (const entry of dataset.cases) {
    const { id, context = {}, items: local } = entry;
    const expected = source === 'inputs-only' ? undefined : entry.expected;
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
    inputs.push({ context, items });
    assembled.push(reference);
    references.delete(id);
  }
  if (references.size) return failure('UNKNOWN_CASE', 'A reference ID does not exist in this dataset.');
  return { inputs, split: dataset.split, references: assembled };
}
