import { Ajv2020 } from 'ajv/dist/2020.js';
import { decisions } from '../core/types.ts';
import { isRow } from '../security/fields.ts';
import type { EvaluationDataset, Gold, Prediction, ScoreOptions, CaseScore } from './types.ts';

const validator = new Ajv2020({ ownProperties: true });
const id = { type: 'string', pattern: '\\S' };
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const number = { type: 'number' };
const rate = { type: 'number', minimum: 0, maximum: 1 };
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const ids = { type: 'array', uniqueItems: true, items: id };
const code = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,79}$' };
const identity = { id, input_fingerprint: digest };
const answer = { decision: { enum: decisions }, choice: id, labels: ids };

function object(properties: object, required: string[] = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

function variant(fields: object, required: string[], success = false) {
  return object({ ...identity, ...(success && { status: { const: 'success' } }), ...fields }, ['id', ...required]);
}
const answers = (success: boolean) => Object.entries(answer).map(([field, schema]) => variant({ [field]: schema }, [field], success));

// Offline identity must bind content, not a mutable pathname. Scoring never opens an image file.
validator.addKeyword({ keyword: 'inlineImage', type: 'object', validate: (_: unknown, value: unknown) => {
  if (!isRow(value) || value.type !== 'image' || Object.keys(value).length !== 3) return false;
  if (value.source === 'bytes') return value.data instanceof Uint8Array || value.data instanceof ArrayBuffer;
  return (value.source === 'base64' || value.source === 'data-url') && typeof value.data === 'string';
} });
const fields = { type: 'object', additionalProperties: { anyOf: [
  number, { type: 'string' }, { type: 'boolean' }, { type: 'null' }, { type: 'object', inlineImage: true },
] } };
const items = { type: 'array', minItems: 1, items: fields };
export const validDataset = validator.compile<EvaluationDataset>(object({
  schema_version: { const: '1' }, split: { enum: ['development', 'holdout'] }, items,
  cases: { type: 'array', minItems: 1, items: object({
    id, name: id, context: fields, items, expected: { type: 'object', minProperties: 1 },
  }, ['id']) },
}, ['schema_version', 'split', 'cases']));

const validReferences = validator.compile<Gold[]>({
  type: 'array', minItems: 1, items: { oneOf: [
    variant({}, []), ...answers(false),
    variant({ score: { anyOf: [number, { type: 'array', minItems: 2, maxItems: 2, items: number }] } }, ['score']),
    variant({ relevant_ids: ids }, ['relevant_ids']),
    variant({ relevance: { type: 'object', minProperties: 1, propertyNames: id, additionalProperties: { type: 'number', minimum: 0 } },
      complete: { type: 'boolean' } }, ['relevance']),
  ] },
});
export function validGold(value: unknown): value is Gold[] {
  return validReferences(value) && value.every((row) => !('score' in row) || typeof row.score === 'number' || row.score[0] <= row.score[1]);
}
export const validPredictions = validator.compile<Prediction[]>({
  type: 'array', items: { oneOf: [
    ...answers(true), variant({ score: number }, ['score'], true),
    variant({ ranked_ids: ids, raw_ranked_ids: ids }, ['ranked_ids'], true),
    variant({ status: { enum: ['failed', 'timed_out', 'cancelled'] }, error: object({ code }, ['code']) }, ['status', 'error']),
  ] },
});
const metricName = { type: 'string', pattern: '^(accuracy|answer_coverage|answered_accuracy|execution_coverage|no_match_accuracy|mrr|(?:raw_hit|hit|precision|recall|ndcg)@[1-9][0-9]*)$' };
function byMetric(value: object) {
  return { type: 'object', minProperties: 1, propertyNames: metricName, additionalProperties: value };
}
const gates = { ...object({
  minimum: byMetric(rate), min_coverage: byMetric(rate), max_drop: byMetric(rate), max_regressions: byMetric(count),
}), minProperties: 1 };
export const validOptions = validator.compile<ScoreOptions>(object({
  k: { type: 'array', minItems: 1, uniqueItems: true, items: { ...count, minimum: 1 } },
  relevance_threshold: { type: 'number', exclusiveMinimum: 0 }, gates,
}));
export const validCases = validator.compile<CaseScore[]>({
  type: 'array', minItems: 1, items: object({
    id, status: { enum: ['success', 'failed', 'missing', 'timed_out', 'cancelled'] }, error_code: code,
    kind: { enum: ['retrieval', 'no_match', 'unlabeled', 'decision', 'choice', 'score', 'labels'] },
    empty: { type: 'boolean' }, input_fingerprint: { anyOf: [digest, { type: 'null' }] },
    expected_fingerprint: { anyOf: [digest, { type: 'null' }] },
    scores: byMetric({ anyOf: [rate, { type: 'null' }] }),
    blocked_by: { type: 'object', propertyNames: metricName, additionalProperties: ids },
  }, ['id', 'status', 'kind', 'empty', 'input_fingerprint', 'expected_fingerprint', 'scores', 'blocked_by']),
});
