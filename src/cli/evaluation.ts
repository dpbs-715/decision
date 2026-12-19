import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { failure, type Failure } from '../core/result.ts';
import { compareDocuments } from '../evaluation/compare.ts';
import { scoreDatasetDocuments } from '../evaluation/dataset.ts';
import { scoreDocuments } from '../evaluation/score.ts';
import type { ScoreOptions } from '../evaluation/types.ts';
import { validOptions } from '../evaluation/validation.ts';
import { isRow } from '../security/fields.ts';
import { loadDocument } from './documents.ts';
import { present } from './human.ts';

const path = { type: 'string', multiple: true } as const;
const invalid = () => failure('INVALID_ARGUMENTS', 'Use eval score --predictions <file> --gold <file> or eval compare <baseline> <current>.');

function settings(file?: string): { options: ScoreOptions; baseline?: string } | Failure {
  if (!file) return { options: {} };
  const doc = loadDocument(file);
  if (doc.status === 'failed') return doc;
  const problem = failure('INVALID_EVALUATION', 'Invalid evaluation configuration.');
  if (!isRow(doc.value)) return problem;
  const { baseline, ...options } = doc.value;
  if (!validOptions(options)) return problem;
  if (baseline === undefined) return { options };
  if (typeof baseline !== 'string' || !baseline.trim() || baseline === '-' || file === '-') return problem;
  return { options, baseline: resolve(dirname(file), baseline) };
}

function score(predictions: string, gold: string | undefined, options: ScoreOptions, dataset?: string, candidates?: string) {
  const inputs = loadDocument(predictions, 'records');
  if (inputs.status === 'failed') return inputs;
  const references = gold ? loadDocument(gold, 'records') : { status: 'success' as const, value: [] };
  if (references.status === 'failed') return references;
  if (!dataset) return scoreDocuments(inputs.value, references.value, options);
  const source = loadDocument(dataset);
  if (source.status === 'failed') return source;
  let definition = source.value;
  if (candidates) {
    if (!isRow(definition) || 'items' in definition) return invalid();
    const shared = loadDocument(candidates, 'records');
    if (shared.status === 'failed') return shared;
    const items = isRow(shared.value) ? shared.value.items : shared.value;
    if (!Array.isArray(items)) return failure('INVALID_CANDIDATES', 'Expected a candidate array or a document with items.');
    definition = { ...definition, items };
  }
  return scoreDatasetDocuments(definition, inputs.value, references.value, options);
}

export function evaluateCommand(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      predictions: path, gold: path, config: path, baseline: path, dataset: path, candidates: path, format: path,
      'require-pass': { type: 'boolean', multiple: true },
    } });
  } catch {
    return invalid();
  }
  const { positionals, values } = parsed;
  const [command, first, second] = positionals;
  if (Object.values(values).some((entries) => entries.length !== 1 || !entries[0])) return invalid();
  const format = values.format?.[0] ?? 'json';
  if (!['json', 'text', 'table'].includes(format)) return invalid();
  const predictions = values.predictions?.[0];
  const gold = values.gold?.[0];
  const dataset = values.dataset?.[0];
  const candidates = values.candidates?.[0];
  const config = values.config?.[0];
  const baseline = values.baseline?.[0];
  if ([predictions, gold, dataset, candidates, config, baseline, first, second].filter((file) => file === '-').length > 1) return invalid();
  const settingsResult = settings(config);
  if ('error' in settingsResult) return settingsResult;
  const { options } = settingsResult;
  if (command === 'score') {
    if (positionals.length !== 1 || !predictions || (!gold && !dataset) || (candidates && !dataset) || baseline || settingsResult.baseline) return invalid();
    return present(score(predictions, gold, options, dataset, candidates), format);
  }
  if (command !== 'compare' || !first || positionals.length > 3 || predictions || gold || dataset || candidates ||
      options.k || options.relevance_threshold !== undefined || (second && baseline)) return invalid();
  const reference = second ? first : baseline ?? settingsResult.baseline;
  if (!reference) return invalid();
  const before = loadDocument(reference);
  if (before.status === 'failed') return before;
  const after = loadDocument(second ?? first);
  if (after.status === 'failed') return after;
  return present(compareDocuments(before.value, after.value, options.gates), format);
}
