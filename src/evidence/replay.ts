import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validateId } from '../core/engine.ts';
import { failure, type Failure } from '../core/result.ts';
import type { Output, ResultRow } from '../core/types.ts';
import { validModelId, validProviderName } from '../providers/contract.ts';
import { prepareRecipe } from '../recipes/recipe.ts';
import { isRow } from '../security/fields.ts';
import { evidenceVersion, fingerprints, predictionKinds, type EvaluationManifest } from './format.ts';

export interface ReplayOptions { allowPartial?: boolean }
interface Missing { index: number; code: string }
export type ReplayResult = Failure | (Output & {
  source: 'replay'; total: number; provider: string; model: string; actual_models: (string | null)[];
} & (
  | { status: 'success'; completeness: 'complete' }
  | { status: 'partial'; completeness: 'incomplete'; succeeded: number; missing: Missing[] }
));
const invalid = () => failure('INVALID_EVIDENCE', 'Expected a verified evidence file with a valid header and footer.');

function readEvidence(path: string) {
  let lines: string[];
  try {
    lines = readFileSync(path, 'utf8').split('\n');
  } catch (error) {
    if (error instanceof Error && 'code' in error) return failure('FILE_READ_ERROR', 'Could not read the evidence file.');
    throw error;
  }
  if (lines.pop() !== '' || lines.length < 3) return invalid();
  let records: unknown[];
  try {
    records = lines.map((line) => JSON.parse(line));
  } catch (error) {
    if (error instanceof SyntaxError) return invalid();
    throw error;
  }
  const header = records[0];
  const footer = records.at(-1);
  const total = records.length - 2;
  if (!isRow(header) || header.type !== 'header' || header.version !== evidenceVersion(header.evaluation, header.batch_size) ||
      typeof header.task !== 'string' || typeof header.model !== 'string' || header.total !== total ||
      !isRow(footer) || footer.type !== 'footer' || footer.task !== header.task || footer.total !== total ||
      typeof footer.status !== 'string' || !['success', 'failed', 'partial', 'cancelled', 'timed_out'].includes(footer.status) ||
      !Array.isArray(footer.requests)) return invalid();
  // The v1 digest covers the entire file. Partial execution does not excuse a torn or changed file.
  const digest = createHash('sha256');
  for (const line of lines.slice(0, -1)) digest.update(line + '\n');
  const { digest: expectedDigest, ...metadata } = footer;
  if (expectedDigest !== digest.update(JSON.stringify(metadata)).digest('hex')) return invalid();
  // Older v1 records predate custom providers and were exclusively TypeSafe runs.
  const provider = header.provider === undefined ? 'typesafe' : header.provider;
  if ((provider !== 'typesafe' && !validProviderName(provider)) || !validModelId(header.model)) return invalid();
  const batchSize = header.batch_size;
  if (batchSize !== undefined && (provider !== 'typesafe' || typeof batchSize !== 'number' ||
      !Number.isSafeInteger(batchSize) || batchSize < 2)) return invalid();
  const original = prepareRecipe(header.recipe);
  if (original.status === 'failed') return invalid();
  const expected = fingerprints(original.recipe);
  if (Object.entries(expected).some(([key, hash]) => header[key] !== hash)) return invalid();
  return { status: 'success' as const, provider, model: header.model, total, original, expected, footer, batchSize,
    evaluation: header.evaluation, requests: footer.requests as unknown[], items: records.slice(1, -1) };
}

function validManifest(value: unknown, total: number): value is EvaluationManifest {
  if (!isRow(value) || (value.split !== 'development' && value.split !== 'holdout') ||
      !predictionKinds.some((kind) => kind === value.prediction) || !Array.isArray(value.cases)) return false;
  const ids = new Set<string>();
  let count = 0;
  for (const row of value.cases) {
    if (!isRow(row) || validateId(row.id, count, ids) || typeof row.count !== 'number' || !Number.isSafeInteger(row.count) ||
        row.count < 1 || (value.prediction !== 'ranking' && row.count !== 1) ||
        typeof row.input_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.input_fingerprint)) return false;
    count += row.count;
  }
  return count === total;
}

export function replayFile(path: string, replacement?: unknown, options: ReplayOptions = {}): ReplayResult {
  const restored = restoreRows(path, replacement, options, 'run');
  if ('error' in restored) return restored;
  const { partial, rows, missing, provider, model, actual, total, current } = restored;
  const outcome = partial
    ? { status: 'partial', completeness: 'incomplete', succeeded: rows.length, missing } as const
    : { status: 'success', completeness: 'complete' } as const;
  return { ...outcome, source: 'replay', provider, model, actual_models: [...actual], total, ...current.policy.project(rows) };
}

export function restoreRows(path: string, replacement: unknown, options: ReplayOptions, kind: 'run' | 'evaluation') {
  if (options.allowPartial !== undefined && typeof options.allowPartial !== 'boolean') {
    return failure('INVALID_ARGUMENTS', 'allowPartial must be a boolean.');
  }
  const file = readEvidence(path);
  if (file.status === 'failed') return file;
  const { original, expected, footer, total, provider, model } = file;
  const evaluation = file.evaluation;
  if (evaluation !== undefined && !validManifest(evaluation, total)) return invalid();
  if ((kind === 'evaluation') !== (evaluation !== undefined)) {
    return failure('INCOMPATIBLE_EVIDENCE', 'Use eval score for evaluation evidence and replay for ordinary runs.');
  }
  const partial = footer.status !== 'success';
  if (partial && !options.allowPartial) return invalid();
  const current = replacement === undefined ? original : prepareRecipe(replacement);
  if (current.status === 'failed') return current;
  if (fingerprints(current.recipe).judgment_fingerprint !== expected.judgment_fingerprint) {
    return failure('INCOMPATIBLE_EVIDENCE', 'The judgment definition changed. Recompute it before replaying.');
  }

  const namespaces = evaluation?.cases.flatMap(({ count }) => Array<Set<string>>(count).fill(new Set<string>()));
  const actual = new Set<string | null>();
  const answered = new Set<number>();
  const attempted = new Set<number>();
  for (const request of file.requests) {
    if (!isRow(request) || typeof request.index !== 'number' || !Number.isInteger(request.index) ||
        request.index < 0 || request.index >= total || typeof request.attempts !== 'number' ||
        !Number.isSafeInteger(request.attempts) || request.attempts < 1) return invalid();
    const start = request.index;
    const indices = file.batchSize === undefined ? [start] : request.indices;
    if (file.batchSize === undefined && request.indices !== undefined) return invalid();
    if (!Array.isArray(indices) || !indices.length || indices.length > (file.batchSize ?? 1)) return invalid();
    for (const [offset, index] of indices.entries()) {
      if (index !== start + offset || index >= total || namespaces?.[index] !== namespaces?.[start] ||
          (file.batchSize !== undefined && attempted.has(index))) return invalid();
      attempted.add(index);
    }
    if (request.model === undefined) continue;
    if (request.model !== null && !validModelId(request.model)) return invalid();
    if (provider === 'typesafe' && (!request.model || !/^jev-\d+\.\d+\.\d+$/.test(request.model) ||
        (model !== 'jev-latest' && model !== 'jev-preview' && request.model !== model))) return invalid();
    for (const index of indices) answered.add(index);
    actual.add(request.model);
  }
  // File order is completion order. Identity is scoped by the original index, not by line number.
  const ids = new Set<string>();
  const itemIds: (string | undefined)[] = [];
  const seen = new Set<number>();
  const rows: ResultRow[] = [];
  const missing: Missing[] = [];
  const counts = { failed: 0, not_started: 0, cancelled: 0 };
  for (const row of file.items) {
    if (!isRow(row) || row.type !== 'item') return invalid();
    const { index, id, status, judgments } = row;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total || seen.has(index) ||
        (evaluation?.prediction === 'ranking' && id === undefined) ||
        (id !== undefined && (typeof id !== 'string' || validateId(id, index, namespaces?.[index] ?? ids)))) return invalid();
    itemIds[index] = id;
    seen.add(index);
    if (status !== 'success') {
      if (!partial || (status !== 'failed' && status !== 'not_started' && status !== 'cancelled') ||
          ((status === 'not_started') === attempted.has(index))) return invalid();
      const code = status === 'failed' ? row.code : status.toUpperCase();
      if (typeof code !== 'string' || !/^[A-Z_]+$/.test(code)) return invalid();
      counts[status]++;
      missing.push({ index, code });
      continue;
    }
    if (!answered.has(index) || !isRow(judgments) ||
        Object.values(judgments).some((value) => typeof value !== 'number' && typeof value !== 'string')) return invalid();
    const result = { index, ...(id !== undefined && { id }), judgments: judgments as Record<string, string | number> };
    if (current.policy.compute(result)) return invalid();
    rows.push(result);
  }
  if (!rows.length || footer.succeeded !== rows.length || footer.failed !== counts.failed ||
      (footer.cancelled ?? 0) !== counts.cancelled || (footer.not_started ?? 0) !== counts.not_started) return invalid();
  rows.sort((a, b) => a.index - b.index);
  missing.sort((a, b) => a.index - b.index);
  return { partial, rows, missing, provider, model, actual, total, current, evaluation, itemIds };
}
